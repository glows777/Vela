/**
 * Vela Mono Tailwind class maps for Projects workspace, floating Overview
 * rail, inline thread pills, batch proposal cards, P2P approval cards,
 * pure-conversation thread drill-down, and fullscreen `<HerdrChatView />` dialog.
 *
 * Strictly consumes runtime `--vela-*` theme tokens from `tokens.generated.css`.
 */

export const projectStyles = {
  shell:
    'relative flex flex-1 min-w-0 min-h-0 bg-canvas text-ink overflow-hidden',
  mainCol: 'relative flex flex-1 flex-col min-w-[360px] min-h-0 @container',
  mainHeader:
    'flex flex-none items-center justify-between gap-3 h-[var(--vela-header-height)] px-[18px] app-drag data-[sidebar-collapsed=true]:data-[mac=true]:pl-[84px]',
  headerLeft: 'flex items-center gap-2.5 min-w-0 app-no-drag',
  headerRight: 'flex items-center gap-1.5 flex-none app-no-drag',
  titleWrap: 'flex items-center gap-2 min-w-0',
  projectTitle:
    'm-0 text-[15px] font-semibold tracking-[-0.015em] text-ink truncate select-none',
  hostChip:
    'inline-flex flex-none items-center gap-1.5 h-[20px] px-[7px] rounded-[6px] bg-fill-quiet border border-hairline font-mono text-[11px] font-medium text-muted max-w-[140px] truncate select-none',
  projectSubtitle:
    'hidden @[540px]:inline font-mono text-[11.5px] text-subtle truncate max-w-[260px]',
  iconBtn:
    'vela-tactile inline-flex flex-none items-center justify-center size-[28px] p-0 border-0 rounded-[8px] bg-transparent text-muted cursor-default hover:bg-sidebar-hover hover:text-ink data-[active=true]:bg-nav-selected data-[active=true]:text-on-nav-selected',
  overviewToggle:
    'vela-tactile relative inline-flex flex-none items-center gap-1.5 h-[30px] px-[11px] border-0 rounded-[8px] bg-transparent text-muted text-[13px] font-medium cursor-default hover:bg-sidebar-hover hover:text-ink data-[active=true]:bg-nav-selected data-[active=true]:text-on-nav-selected data-[active=true]:font-semibold',
  overviewDot:
    'size-[6.5px] rounded-full bg-accent shadow-[0_0_0_2px_var(--vela-accent-soft)]',
  menuWrap: 'relative flex-none',
  dropdownMenu:
    'absolute right-0 top-[calc(100%+6px)] z-40 min-w-[224px] max-h-[min(320px,50vh)] overflow-y-auto p-[5px] rounded-[12px] bg-popover backdrop-blur-[18px] shadow-popover flex flex-col gap-0.5',
  dropdownItem:
    'w-full flex items-center justify-between gap-3 px-2.5 py-[7px] border-0 rounded-[7px] bg-transparent text-ink text-[12.5px] text-left cursor-default hover:bg-menu-hover focus-visible:bg-menu-hover focus-visible:outline-none disabled:opacity-45',
  dropdownHint: 'text-subtle text-[11px] font-mono tabular-nums flex-none',
  dropdownSep: 'h-px border-0 bg-hairline my-[3px] mx-1.5',

  // Inline Thread Pill (Direction 2A: elevated semantic capsule distinct from flat inline `code`)
  threadPill:
    'group/pill relative -top-[1px] inline-flex items-center gap-[5px] max-w-full py-[1.5px] pr-[6px] pl-[7px] mx-[2px] border border-paper-edge rounded-full bg-paper text-ink text-[12.5px] font-medium leading-[1.35] align-middle cursor-pointer select-none shadow-[0_1px_2px_rgba(0,0,0,0.045)] [transition:background-color_120ms_var(--vela-ease-standard),border-color_120ms_var(--vela-ease-standard),box-shadow_120ms_var(--vela-ease-standard),transform_90ms_var(--vela-ease-standard)] hover:border-border-strong hover:bg-surface-subtle active:scale-[0.985] focus-visible:outline-2 focus-visible:outline-focus-ring focus-visible:outline-offset-1',
  threadPillLive:
    'border-[color-mix(in_oklab,var(--vela-live-dot)_28%,var(--vela-paper-edge))] bg-[color-mix(in_oklab,var(--vela-live-dot)_5.5%,var(--vela-paper))] hover:border-[color-mix(in_oklab,var(--vela-live-dot)_50%,var(--vela-border-strong))] hover:bg-[color-mix(in_oklab,var(--vela-live-dot)_10%,var(--vela-paper))]',
  threadPillWaiting:
    'border-need-ring bg-need-soft text-accent-ink hover:border-accent hover:bg-accent-soft',
  threadPillActive:
    'bg-live-soft border-live-dot shadow-[0_0_0_2px_color-mix(in_oklab,var(--vela-live-dot)_20%,transparent)]',
  threadPillWaitingActive:
    'bg-need-soft border-accent shadow-[0_0_0_2px_var(--vela-need-ring)]',
  threadPillLabel: 'min-w-0 truncate',
  threadPillChevron:
    'flex-none text-subtle opacity-75 transition-[transform,opacity] duration-120 ease-standard group-hover/pill:translate-x-[1.5px] group-hover/pill:opacity-100',

  // Start new threads batch proposal card (Direction 1A: compact decision list + prompt disclosure + auto-collapsed settled strip)
  proposalCard:
    'rounded-[14px] bg-paper border border-hairline shadow-paper overflow-hidden my-2',
  proposalHead: 'px-3.5 py-2.5 border-b border-b-hairline flex flex-col gap-1',
  proposalHeadTop: 'flex items-center justify-between gap-2 min-w-0',
  proposalHeadLeft: 'inline-flex items-center gap-1.5 min-w-0',
  proposalHeading:
    'text-[12.5px] font-semibold text-ink tracking-[-0.005em] whitespace-nowrap flex-none',
  proposalCountPill:
    'inline-flex items-center justify-center h-[18px] min-w-[18px] px-1.5 rounded-full bg-fill-quiet text-muted font-mono text-[11px] font-semibold tabular-nums flex-none',
  proposalHeadStatus:
    'text-[11.5px] text-subtle whitespace-nowrap tabular-nums flex-none',
  proposalSummaryWrap: 'flex items-baseline gap-1.5 min-w-0',
  proposalSummary:
    'm-0 flex-1 min-w-0 text-[12px] text-muted leading-[1.45] break-words',
  proposalSummaryToggle:
    'vela-tactile flex-none border-0 rounded-[4px] px-1 py-0 bg-transparent text-[11px] font-medium text-subtle cursor-default hover:bg-fill-quiet hover:text-ink',
  proposalList: 'flex flex-col',
  proposalRow:
    'px-3.5 py-2.5 border-b border-b-hairline last:border-b-0 flex flex-col gap-1.5',
  proposalRowMain: 'flex items-start gap-2.5 min-w-0',
  proposalIcon: 'mt-0.5 text-subtle flex-none',
  proposalInfo: 'flex-1 min-w-0 flex flex-col gap-0.5',
  proposalTitle:
    'text-[13.5px] font-semibold text-ink tracking-[-0.01em] leading-[1.35] line-clamp-2',
  proposalDesc: 'text-[12.5px] text-muted leading-[1.4] truncate',
  proposalMeta:
    'mt-0.5 flex flex-wrap items-center gap-1.5 font-mono text-[11px] text-subtle min-w-0',
  proposalBranch: 'max-w-[260px] truncate',
  proposalPromptChip:
    'vela-tactile inline-flex items-center gap-0.5 h-[19px] px-1.5 border border-hairline rounded-[5px] bg-surface-subtle text-muted font-sans text-[11px] font-medium cursor-default hover:bg-fill-quiet hover:text-ink hover:border-paper-edge data-[open=true]:bg-fill-quiet data-[open=true]:text-ink data-[open=true]:border-paper-edge',
  proposalPromptDrawer:
    'ml-[25px] mt-1 rounded-[9px] bg-surface-subtle border border-hairline overflow-hidden',
  proposalPromptDrawerHead:
    'flex items-center justify-between gap-2 px-2.5 py-1.5 border-b border-b-hairline font-mono text-[10.5px] text-subtle',
  proposalPromptCopyBtn:
    'vela-tactile inline-flex items-center justify-center size-[20px] p-0 border-0 rounded-[5px] bg-transparent text-subtle cursor-default hover:bg-fill-quiet hover:text-ink',
  proposalPromptText:
    'max-h-[200px] overflow-y-auto px-2.5 py-2 text-[12px] leading-[1.55] text-muted whitespace-pre-wrap break-words selectable',
  proposalActions: 'flex items-center gap-1 flex-none',
  proposalOpenBtn:
    'vela-tactile inline-flex items-center justify-center gap-1.5 h-[26px] px-2.5 border border-hairline rounded-[8px] bg-surface-subtle text-ink text-[12px] font-medium cursor-default hover:bg-fill-quiet hover:border-paper-edge',
  proposalFooter:
    'px-3.5 py-2 border-t border-t-hairline bg-surface-subtle flex items-center justify-between gap-2.5 flex-wrap',
  proposalQuietBtn:
    'vela-tactile inline-flex items-center justify-center gap-1 h-[26px] px-2 border-0 rounded-[7px] bg-transparent text-subtle text-[12px] font-medium whitespace-nowrap cursor-default hover:bg-fill-quiet hover:text-ink disabled:opacity-45',
  proposalSettledBar:
    'px-3.5 py-2 flex items-center justify-between gap-2 flex-wrap',
  proposalSettledLeft: 'flex items-center gap-2 min-w-0 flex-wrap flex-1',
  proposalSettledChips: 'inline-flex items-center gap-1.5 flex-wrap min-w-0',
  proposalSettledChip:
    'vela-tactile inline-flex items-center gap-1.5 h-[23px] max-w-[210px] pl-[7px] pr-2 border-0 rounded-[6px] bg-fill-quiet text-ink text-[12px] font-medium cursor-default hover:bg-surface-active',
  proposalDoneNote:
    'text-[12.5px] text-done font-semibold whitespace-nowrap inline-flex items-center gap-1.5 flex-none',
  btnOutline:
    'vela-tactile inline-flex items-center justify-center gap-1.5 h-[27px] px-2.5 border border-paper-edge rounded-[8px] bg-paper text-ink text-[12px] font-medium cursor-default hover:bg-fill-quiet disabled:opacity-45',
  btnPrimary:
    'vela-tactile inline-flex items-center justify-center gap-1.5 h-[30px] px-3.5 border-0 rounded-[8.5px] bg-button text-on-button text-[12.5px] font-semibold cursor-default hover:bg-button-hover disabled:opacity-45',
  btnGhostDanger:
    'vela-tactile inline-flex items-center justify-center gap-1 h-[30px] px-[11px] border-0 rounded-[8px] bg-transparent text-muted text-[12.5px] font-medium cursor-default hover:bg-accent-soft hover:text-accent-ink disabled:opacity-45',

  // Cross-Project 3-Button P2P Approval Card
  p2pCard:
    'rounded-[14px] bg-paper border border-need-ring shadow-paper px-4 py-3.5 flex flex-col gap-2.5 my-2',
  p2pCardSettled: 'border-hairline',
  p2pHead:
    'flex items-center gap-2 flex-wrap text-[12.5px] font-semibold text-ink',
  p2pRoute:
    'font-mono text-[11.5px] px-[7px] py-[2px] rounded-[6px] bg-fill-quiet text-muted',
  p2pPreview:
    'max-h-[33vh] overflow-y-auto px-3 py-2.5 rounded-[10px] bg-surface-subtle border border-hairline text-[13px] leading-[1.5] text-ink whitespace-pre-wrap selectable',
  p2pActions: 'flex items-center gap-2 flex-wrap',
  p2pHint: 'ml-auto text-[11.5px] text-subtle',

  // Right Floating Overview Card (symmetric 440px default, resizable 340–760px, 14px paper card; <=980px drawer overlay)
  rightWrap:
    'relative flex-none py-2 pr-2 pl-0 flex data-[dragging=true]:transition-none max-[980px]:fixed max-[980px]:inset-y-0 max-[980px]:right-0 max-[980px]:z-40 max-[980px]:w-[min(440px,calc(100vw-24px))] max-[980px]:p-2',
  rightResizer: 'vela-panel-resizer vela-panel-resizer-floating app-no-drag',
  rightResizerDragging: 'vela-panel-resizer-dragging',
  rightScrim: 'hidden max-[980px]:block fixed inset-0 z-30 bg-scrim',
  rightCard:
    'relative flex-1 min-w-0 flex flex-col bg-paper border border-sidebar-edge rounded-sidebar shadow-paper overflow-hidden',
  rightHead:
    'h-[48px] flex-none pr-3 pl-4 border-b border-b-hairline flex items-center justify-between gap-2',
  rightTabs: 'flex items-center gap-4',
  rightTab:
    'relative h-[48px] p-0 border-0 bg-transparent text-subtle text-[13.5px] font-medium inline-flex items-center gap-1.5 cursor-default [transition:color_120ms_var(--vela-ease-standard)] hover:text-ink data-[active=true]:text-ink data-[active=true]:font-semibold',
  rightTabIndicator:
    'pointer-events-none absolute inset-x-0 bottom-0 h-[1.5px] rounded-full bg-ink',
  rightHeadActions: 'flex items-center gap-0.5 flex-none',
  rightBody:
    'flex-1 min-h-0 overflow-y-auto px-3.5 pt-3.5 pb-4 flex flex-col gap-3',

  // Threads Tab (NO greeting hero block!)
  threadsToolbar: 'flex items-center justify-between gap-2 px-0.5',
  inlineSearch:
    'flex-1 min-w-0 h-[28px] px-2.5 rounded-[8px] border border-hairline bg-surface-subtle text-ink text-[12.5px] outline-none focus:border-border-strong',
  quietChip:
    'vela-tactile inline-flex items-center gap-1 h-[24px] px-2 border-0 rounded-[6px] bg-transparent text-muted text-[12px] cursor-default hover:bg-fill-quiet hover:text-ink',
  statusGroup: 'flex flex-col gap-[3px]',
  groupBar:
    'flex items-center gap-1.5 w-full h-[30px] px-2.5 border-0 rounded-[8px] bg-surface-subtle text-muted text-[12.5px] font-medium text-left cursor-default',
  groupBarWaiting: 'bg-need-soft text-accent-ink',
  groupCount: 'text-[12px] opacity-75 tabular-nums',
  threadRowWrap: 'relative',
  threadRow:
    'group/row flex items-center gap-2 w-full min-h-[38px] px-2.5 py-1.5 rounded-[9px] bg-transparent [transition:background-color_100ms_var(--vela-ease-standard)] hover:bg-menu-hover data-[active=true]:bg-nav-selected/50',
  threadRowBtn:
    'flex flex-1 min-w-0 items-center gap-2 p-0 border-0 bg-transparent text-left cursor-default focus-visible:outline-none',
  threadRowMain: 'flex-1 min-w-0 flex items-baseline gap-1.5 overflow-hidden',
  threadRowTitle:
    'text-[13px] font-semibold text-ink whitespace-nowrap shrink-0 max-w-[56%] truncate',
  threadRowStep: 'text-[12.5px] text-subtle whitespace-nowrap truncate min-w-0',
  threadRowRight: 'flex items-center gap-1.5 flex-none',
  threadRowTime: 'text-[11.5px] text-subtle tabular-nums',
  progressPill:
    'h-[23px] pr-[7px] pl-[5px] border border-hairline rounded-full bg-paper text-muted text-[11.5px] font-medium tabular-nums inline-flex items-center gap-1 cursor-default [transition:border-color_110ms_var(--vela-ease-standard),background-color_110ms_var(--vela-ease-standard)] hover:border-border-strong hover:bg-surface-subtle hover:text-ink data-[open=true]:border-border-strong data-[open=true]:bg-surface-subtle data-[open=true]:text-ink',
  prPill:
    'h-[22px] px-[7px] border border-hairline rounded-full bg-paper text-ink font-mono text-[11px] tabular-nums inline-flex items-center gap-1',
  tasksPopover:
    'absolute top-[calc(100%+2px)] right-2 left-6 z-40 max-h-[33vh] overflow-y-auto px-3.5 py-3 rounded-[13px] bg-popover backdrop-blur-[18px] shadow-popover flex flex-col gap-1.5',
  tasksPopHead:
    'text-[11.5px] font-semibold text-subtle flex items-center justify-between',
  taskItem: 'flex items-start gap-2 text-[12.5px] leading-[1.4] text-muted',
  taskItemActive: 'text-ink font-semibold',
  taskItemPending: 'text-subtle',

  // Drilled-In Thread View (pure conversation — ZERO sub-bar!)
  breadcrumb: 'flex items-center gap-1.5 min-w-0 text-[13.5px]',
  crumbBack:
    'vela-tactile border-0 py-[3px] px-1.5 -ml-1.5 rounded-[6px] bg-transparent text-subtle font-medium flex-none cursor-default hover:bg-menu-hover hover:text-ink',
  crumbSep: 'text-subtle opacity-60 flex-none',
  crumbCurrent: 'font-semibold text-ink truncate',
  forwardedLink:
    'vela-tactile inline-flex max-w-full py-1 px-0.5 border-0 bg-transparent text-subtle text-[12.5px] text-left items-center gap-1 cursor-default hover:text-ink',
  forwardedBox:
    'mt-1.5 px-2.5 py-2 rounded-[9px] bg-surface-subtle text-[12.5px] text-muted border-l-2 border-l-border-strong whitespace-pre-wrap break-words overflow-x-auto max-w-full selectable',
  inlineTasksCard:
    'max-h-[33vh] overflow-y-auto px-3 py-2.5 rounded-[12px] bg-paper border border-hairline flex flex-col gap-1.5',
  askCard:
    'px-3.5 py-3 rounded-[12px] bg-need-soft border border-need-ring flex flex-col gap-2',
  askHead:
    'flex items-center justify-between gap-2 text-[12px] font-semibold text-accent-ink',
  askLock: 'font-mono text-[10.5px] font-medium opacity-80',
  askCmd:
    'm-0 max-h-[33vh] overflow-y-auto px-2.5 py-2 rounded-[8px] bg-paper border border-hairline font-mono text-[11.5px] text-ink overflow-x-auto whitespace-pre-wrap selectable',
  threadComposerWrap:
    'flex-none px-3 pt-2.5 pb-3 border-t border-t-hairline bg-paper flex flex-col gap-1.5',
  threadComposerBox:
    'flex items-end gap-2 py-2 pr-2.5 pl-3 rounded-[13px] bg-paper border border-paper-edge shadow-paper focus-within:border-border-strong focus-within:shadow-[0_0_0_3px_var(--vela-focus-ring)]',
  threadComposerInput:
    'flex-1 min-w-0 border-0 outline-none bg-transparent text-ink text-[13.5px] leading-[1.45] resize-none max-h-[110px] py-px placeholder:text-subtle',
  sendBtn:
    'vela-tactile grid place-items-center size-[28px] border-0 rounded-[8px] bg-transparent text-muted flex-none cursor-default data-[ready=true]:bg-button data-[ready=true]:text-on-button hover:data-[ready=true]:bg-button-hover disabled:opacity-45',

  // Fullscreen Session Dialog (`calc(100vw - 28px) x calc(100vh - 28px)`, max-w 1520px)
  fullscreenBackdrop:
    'vela-dialog-overlay fixed inset-0 z-50 bg-scrim backdrop-blur-[10px]',
  fullscreenStage:
    'fixed inset-0 z-51 p-[14px] flex items-center justify-center pointer-events-none',
  fullscreenDialog:
    'vela-dialog-content data-[state=open]:pointer-events-auto w-[calc(100vw-28px)] h-[calc(100vh-28px)] max-w-[1520px] rounded-[16px] bg-canvas border border-paper-edge shadow-dialog flex flex-col overflow-hidden',

  // Projects v3 Pure Message Log, Quoted Root, Subscriptions, Attached Outputs & Pending Decisions
  msgTimestamp: 'text-subtle text-[11px] tabular-nums select-none',
  silentBadge:
    'inline-flex items-center h-[17px] px-1.5 rounded-full bg-fill-quiet border border-hairline text-[10px] font-medium text-subtle leading-none select-none',
  systemMessageRow:
    'flex items-center justify-center gap-2 py-1.5 px-3 rounded-[9px] bg-surface-subtle text-[12px] text-muted',
  legacyHintCard:
    'flex items-center justify-between gap-3 px-3.5 py-2.5 rounded-[12px] bg-surface-subtle border border-hairline text-[12.5px] text-muted',
  quotedRootBanner:
    'flex flex-col gap-1 px-3 py-2 rounded-r-[10px] rounded-l-[3px] bg-surface-subtle border-l-2 border-l-border-strong',
  quotedRootHead:
    'flex items-center justify-between gap-2 text-[11px] font-medium text-subtle',
  quotedRootText:
    'm-0 text-[12.5px] leading-[1.5] text-ink whitespace-pre-wrap break-words selectable',
  quotedRootToggle:
    'vela-tactile self-start inline-flex items-center gap-1 mt-0.5 px-1 py-0.5 border-0 rounded-[5px] bg-transparent text-[11px] font-medium text-muted cursor-default hover:text-ink hover:bg-fill-quiet',
  subscriptionBar: 'flex items-center flex-wrap gap-1.5',
  subscriptionBadge:
    'vela-tactile inline-flex items-center gap-1 h-[22px] px-[7px] border border-hairline rounded-full bg-paper text-ink font-mono text-[11px] tabular-nums cursor-default hover:border-border-strong hover:bg-surface-subtle',
  attachedOutputsWrap: 'flex flex-col gap-1.5 pt-0.5',
  attachedImageRow: 'flex flex-wrap items-end gap-1.5 max-w-full',
  attachedChipRow: 'flex flex-wrap items-center gap-1.5 max-w-full',
  attachedChip:
    'vela-tactile group/chip inline-flex items-center gap-1.5 h-[28px] max-w-full px-2 rounded-[8px] border border-hairline bg-paper text-ink text-[12px] font-medium leading-none shadow-[0_1px_1.5px_rgba(0,0,0,0.025)] cursor-pointer [transition:border-color_110ms_var(--vela-ease-standard),background-color_110ms_var(--vela-ease-standard)] hover:border-border-strong hover:bg-surface-subtle focus-visible:outline-2 focus-visible:outline-focus-ring focus-visible:outline-offset-1',
  attachedChipIcon: 'flex-none text-muted',
  attachedChipLabel: 'min-w-0 truncate font-medium text-ink',
  attachedChipHost:
    'flex-none font-mono text-[10.5px] text-subtle max-w-[140px] truncate',
  attachedChipArrow:
    'flex-none text-subtle opacity-70 transition-opacity duration-110 group-hover/chip:opacity-100 group-hover/chip:text-ink',
  attachedTooltip:
    'pointer-events-none fixed z-50 max-w-[320px] px-2.5 py-2 rounded-[10px] bg-popover backdrop-blur-[18px] hc:backdrop-blur-none shadow-popover flex flex-col gap-0.5 text-left',
  attachedTooltipTitle: 'text-[12px] font-semibold text-ink leading-[1.35]',
  attachedTooltipDesc: 'text-[11.5px] text-muted leading-[1.4] line-clamp-3',
  attachedTooltipMeta: 'font-mono text-[10.5px] text-subtle truncate',
  drilldownModeBar:
    'flex flex-none items-center justify-between gap-2 flex-wrap px-3.5 py-1.5 border-b border-b-hairline bg-paper',
  decisionCard:
    'rounded-[10px] border border-hairline bg-paper px-3 py-2.5 flex flex-col gap-1.5',
  decisionHead: 'flex items-center justify-between gap-2 text-[12px]',
  decisionBadge:
    'px-1.5 py-px rounded-[5px] bg-fill-quiet text-[10.5px] font-medium text-muted flex-none',
  decisionSmallBtn:
    'vela-tactile inline-flex items-center justify-center h-[24px] px-2 border border-paper-edge rounded-[6px] bg-paper text-ink text-[11.5px] font-medium flex-none cursor-default hover:bg-fill-quiet disabled:opacity-45',
  decisionSmallPrimary:
    'vela-tactile inline-flex items-center justify-center h-[24px] px-2.5 border-0 rounded-[6px] bg-button text-on-button text-[11.5px] font-semibold flex-none cursor-default hover:bg-button-hover disabled:opacity-45',
  decisionSmallGhost:
    'vela-tactile inline-flex items-center justify-center h-[24px] px-2 border-0 rounded-[6px] bg-transparent text-muted text-[11.5px] font-medium flex-none cursor-default hover:bg-fill-quiet hover:text-ink disabled:opacity-45',
  decisionSmallDanger:
    'vela-tactile inline-flex items-center justify-center h-[24px] px-2 border-0 rounded-[6px] bg-transparent text-muted text-[11.5px] font-medium flex-none cursor-default hover:bg-accent-soft hover:text-accent-ink disabled:opacity-45',
  decisionThreadRow:
    'vela-tactile w-full flex items-center gap-2 px-2.5 py-2 rounded-[9px] border border-need-ring/60 bg-paper cursor-default hover:bg-menu-hover',
} as const
