/**
 * Tailwind class tokens for the Direction A · Ledger Usage view.
 * Zero hardcoded hex values — all surfaces, ink, signals, and chart ramps come
 * from canonical `--vela-*` and `--vela-usage-*` tokens.
 */

export const styles = {
  canvas:
    'vela-usage-canvas flex-1 min-w-0 min-h-0 overflow-y-auto px-[32px] pt-[12px] pb-[48px] bg-canvas [@media(width<=860px)]:px-[16px] [@media(width<=860px)]:pb-[32px]',
  column: 'w-full max-w-[980px] mx-auto flex flex-col gap-[18px] min-w-0',

  header: 'flex flex-col gap-[12px] min-w-0',
  headerTop: 'flex items-center justify-between gap-[12px] flex-wrap min-w-0',
  titleGroup: 'flex items-baseline gap-[10px] min-w-0 flex-wrap',
  title:
    'm-0 text-[20px] font-semibold tracking-[-0.025em] leading-[1.2] text-ink',
  syncMeta:
    'inline-flex items-center gap-[6px] text-[11.5px] text-subtle tabular-nums',
  syncMetaBtn:
    'inline-flex items-center gap-[6px] h-[24px] px-[8px] -ml-[4px] border-0 rounded-[var(--vela-radius-pill)] bg-transparent text-[11.5px] text-subtle tabular-nums cursor-default transition-[background-color,color] duration-[120ms] ease-standard hover:bg-fill-quiet hover:text-ink aria-expanded:bg-fill-quiet aria-expanded:text-ink',
  syncDotOk:
    'size-[6px] rounded-[var(--vela-radius-round)] bg-live-dot shadow-[0_0_0_2px_var(--vela-live-soft)] flex-none',
  syncDotSyncing:
    'vela-usage-dot-syncing size-[6px] rounded-[var(--vela-radius-round)] bg-teal shadow-[0_0_0_2px_var(--vela-live-soft)] flex-none',
  syncDotTimeout:
    'size-[6px] rounded-[var(--vela-radius-round)] bg-[var(--vela-usage-warning)] flex-none',
  syncDotWarn:
    'size-[6px] rounded-[var(--vela-radius-round)] bg-accent shadow-[0_0_0_2px_var(--vela-accent-soft)] flex-none',
  hostRow:
    'flex flex-col gap-[3px] px-[8px] py-[6px] rounded-[8px] bg-surface-subtle/60',
  hostRowTop: 'flex items-center justify-between gap-[8px] min-w-0',
  hostName:
    'inline-flex items-center gap-[6px] text-[12px] font-medium text-ink min-w-0 truncate',
  hostErr: 'text-[10.5px] text-subtle leading-[1.35] break-words pl-[12px]',
  hostBadgeOk:
    'text-[10px] font-semibold px-[5px] py-px rounded-[4px] bg-live-soft text-done flex-none',
  hostBadgeWarn:
    'text-[10px] font-semibold px-[5px] py-px rounded-[4px] bg-accent-soft text-accent-ink flex-none',
  hostBadgeSync:
    'text-[10px] font-semibold px-[5px] py-px rounded-[4px] bg-fill-quiet text-teal flex-none',
  controlsRow: 'flex items-center justify-between gap-[10px] flex-wrap min-w-0',
  cluster: 'flex items-center gap-[6px] flex-wrap min-w-0',
  filterSelect:
    'h-[28px] min-h-[28px] w-auto max-w-[200px] bg-paper px-[11px] pr-[9px] text-[12px] font-medium text-ink shadow-[0_0_0_0.5px_var(--vela-paper-edge),0_1px_2px_rgba(0,0,0,0.03)] hover:not-disabled:bg-surface-subtle',

  quietBtn:
    'inline-flex items-center gap-[6px] h-[28px] px-[11px] border-0 rounded-[var(--vela-radius-pill)] bg-fill-quiet shadow-[inset_0_0_0_0.5px_var(--vela-hairline)] text-muted text-[12px] font-medium cursor-default transition-[background-color,color] duration-[120ms] ease-standard hover:bg-sidebar-selected hover:text-ink aria-expanded:bg-nav-selected aria-expanded:text-on-nav-selected disabled:opacity-55',

  popoverAnchor: 'relative',
  popoverPanel:
    'vela-usage-popover fixed z-[60] w-[296px] max-w-[calc(100vw-24px)] p-[12px] rounded-[12px] bg-popover shadow-popover backdrop-blur-[18px] flex flex-col gap-[8px] focus:outline-none',
  popoverTitle: 'text-[12px] font-semibold text-ink',
  popoverDesc: 'text-[11.5px] text-muted leading-[1.45]',
  popoverNotice:
    'flex items-center gap-[7px] px-[8px] py-[6px] rounded-[8px] bg-surface-subtle text-[11.5px] text-muted',
  popoverError:
    'flex items-center justify-between gap-[8px] px-[9px] py-[7px] rounded-[8px] bg-accent-soft text-accent-ink text-[11.5px] leading-[1.4]',
  planRow:
    'flex items-center justify-between gap-[8px] px-[8px] py-[6px] rounded-[8px] transition-[background-color] duration-[120ms] ease-standard hover:bg-menu-hover',
  planRowLeft: 'flex items-center gap-[8px] min-w-0',
  planRowName: 'text-[12.5px] font-medium text-ink truncate',
  planRowSub: 'text-[11px] text-subtle',

  paperCard:
    'min-w-0 overflow-hidden rounded-paper bg-paper shadow-[0_0_0_0.5px_var(--vela-hairline),var(--vela-paper-shadow)] hc:shadow-[0_0_0_1px_var(--vela-border-strong)]',
  cardHead:
    'flex items-center justify-between gap-[12px] px-[16px] pt-[13px] pb-[10px] flex-wrap',
  cardTitleBlock: 'flex flex-col gap-[1px] min-w-0',
  cardTitle: 'm-0 text-[13px] font-semibold text-ink tracking-[-0.01em]',
  cardSubtitle: 'm-0 text-[11.5px] text-subtle',
  cardBody: 'px-[16px] pt-[4px] pb-[15px] min-w-0',

  quotaCell:
    'vela-usage-quota-cell flex flex-col gap-[7px] px-[14px] py-[11px] min-w-0',
  quotaHead: 'flex items-center justify-between gap-[6px] min-w-0',
  quotaEngine:
    'inline-flex items-center gap-[6px] text-[12px] font-semibold text-ink min-w-0 truncate',
  quotaSourcePill:
    'flex-none font-mono text-[10px] font-medium text-subtle bg-fill-quiet px-[6px] py-[1px] rounded-[var(--vela-radius-pill)]',
  quotaWindows: 'flex flex-col gap-[6px]',
  quotaWin: 'flex flex-col gap-[3px]',
  quotaWinRow: 'flex items-baseline justify-between gap-[8px] text-[11.5px]',
  quotaWinName: 'text-muted truncate min-w-0',
  quotaWinVal: 'inline-flex items-baseline gap-[5px] flex-none tabular-nums',
  quotaReset: 'text-[10.5px] text-subtle',
  quotaTrack:
    'h-[3.5px] rounded-[var(--vela-radius-pill)] bg-progress-track overflow-hidden',
  quotaFill: 'vela-usage-bar-fill h-full rounded-[var(--vela-radius-pill)]',

  kpiCell:
    'vela-usage-kpi-cell flex flex-col gap-[5px] px-[16px] py-[14px] min-w-0',
  kpiLabel:
    'flex items-center justify-between gap-[6px] text-[11.5px] font-medium text-subtle',
  kpiValue:
    'text-[22px] font-semibold tracking-[-0.025em] leading-[1.15] text-ink tabular-nums',
  kpiFoot:
    'flex items-center gap-[6px] flex-wrap text-[11px] text-subtle min-h-[16px] tabular-nums',
  kpiPillGood:
    'px-[5px] py-0 rounded-[4px] bg-live-soft text-done font-semibold text-[10.5px] tabular-nums',
  kpiPillWarn:
    'px-[5px] py-0 rounded-[4px] bg-accent-soft text-accent-ink font-semibold text-[10.5px] tabular-nums',
  kpiPillNeutral:
    'px-[5px] py-0 rounded-[4px] bg-fill-quiet text-muted font-semibold text-[10.5px] tabular-nums',
  kpiLink:
    'border-0 p-0 bg-transparent text-muted underline underline-offset-2 text-[11px] cursor-default hover:text-ink',

  chartLegend: 'flex items-center gap-[8px] flex-wrap mb-[4px]',
  legendChip:
    'inline-flex items-center gap-[5px] px-[7px] py-[2.5px] border-0 rounded-[6px] bg-transparent text-[11.5px] text-muted cursor-default transition-[background-color,opacity,color] duration-[140ms] ease-standard hover:bg-fill-quiet hover:text-ink data-[active=true]:bg-fill-quiet data-[active=true]:text-ink data-[dim=true]:opacity-35',
  legendSwatch: 'size-[8px] rounded-[2px] flex-none',
  chartStage: 'relative w-full pt-[4px] min-w-0',
  dailySvg: 'w-full h-auto max-h-[228px] block overflow-visible',

  drillBanner:
    'flex items-center justify-between gap-[12px] px-[14px] py-[10px] mt-[10px] rounded-[10px] bg-surface-subtle shadow-[inset_0_0_0_0.5px_var(--vela-hairline)] flex-wrap min-w-0',
  drillLeft: 'flex items-center gap-[10px] flex-wrap min-w-0',
  drillDate: 'font-mono text-[12px] font-semibold text-ink',
  drillStats:
    'flex items-center gap-[10px] flex-wrap text-[12px] text-muted tabular-nums',

  heatmapWrap: 'relative min-w-0',
  heatmapScroll: 'overflow-x-auto pb-[6px] max-w-full',
  heatmapFooter:
    'flex items-center justify-between gap-[12px] mt-[8px] text-[11.5px] text-subtle flex-wrap tabular-nums',
  heatmapLegend: 'inline-flex items-center gap-[4px]',
  heatSwatch:
    'size-[11px] rounded-[2.5px] border-[0.5px] border-[var(--vela-usage-heat-stroke)]',

  barList: 'flex flex-col gap-[11px]',
  barItem: 'flex flex-col gap-[5px] min-w-0',
  barItemTop:
    'flex items-center justify-between gap-[8px] text-[12.5px] min-w-0',
  barItemName:
    'inline-flex items-center gap-[7px] font-medium text-ink min-w-0',
  barItemVals:
    'inline-flex items-baseline gap-[8px] text-[12px] text-muted flex-none tabular-nums',
  barTrack:
    'h-[5px] rounded-[var(--vela-radius-pill)] bg-progress-track overflow-hidden',
  barFill: 'vela-usage-bar-fill h-full rounded-[var(--vela-radius-pill)]',
  microBadge:
    'text-[10px] font-semibold px-[5px] py-px rounded-[4px] bg-fill-quiet text-subtle flex-none',
  microBadgePlan:
    'text-[10px] font-semibold px-[5px] py-px rounded-[4px] bg-surface-subtle text-muted shadow-[inset_0_0_0_0.5px_var(--vela-hairline)] flex-none',

  tableScroll: 'overflow-x-auto min-w-0',
  table: 'w-full border-collapse text-[12.5px]',
  th: 'text-right px-[10px] py-[8px] text-[11px] font-semibold text-subtle border-b-[0.5px] border-b-hairline whitespace-nowrap first:text-left [&:nth-child(2)]:text-left',
  td: 'px-[10px] py-[9px] text-right border-b-[0.5px] border-b-rule-list text-muted whitespace-nowrap tabular-nums first:text-left [&:nth-child(2)]:text-left',
  sortBtn:
    'inline-flex items-center gap-[3px] border-0 p-0 bg-transparent text-inherit font-inherit cursor-default transition-[color] duration-[120ms] ease-standard hover:text-ink data-[active=true]:text-ink',
  modelCell:
    'inline-flex items-center gap-[7px] font-mono text-[12px] font-medium text-ink',
  engineCell: 'inline-flex items-center gap-[6px] text-muted text-[12px]',
  costIncluded:
    'inline-flex items-center px-[6px] py-px rounded-[5px] bg-fill-quiet text-muted text-[11px] font-medium',
  costUnknown: 'text-subtle opacity-75 border-b border-dotted border-subtle',

  ttHead:
    'flex items-center justify-between gap-[12px] pb-[6px] mb-[6px] border-b-[0.5px] border-b-hairline font-semibold text-ink',
  ttRow: 'flex items-center justify-between gap-[10px] py-[1.5px] text-muted',
  ttRowLeft: 'inline-flex items-center gap-[6px]',
  ttRowVal: 'text-ink font-medium tabular-nums',
  ttHint:
    'mt-[6px] pt-[5px] border-t-[0.5px] border-t-hairline text-[10.5px] text-subtle',

  stateCard:
    'flex flex-col items-center justify-center gap-[10px] px-[24px] py-[44px] text-center',
  stateTitle: 'm-0 text-[14px] font-semibold text-ink',
  stateDesc: 'm-0 max-w-[44ch] text-[12.5px] text-muted leading-[1.5]',
  errorBanner:
    'flex items-center justify-between gap-[12px] px-[14px] py-[10px] rounded-paper bg-accent-soft text-accent-ink text-[12.5px] flex-wrap',
} as const
