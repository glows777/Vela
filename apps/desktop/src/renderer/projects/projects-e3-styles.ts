/**
 * Vela Mono Tailwind class maps for Slice E3 surfaces:
 * - `Overview › Library` tree-table & Grid view (1:1 2026 Claude Projects)
 * - Centered `720px` File Preview Dialog
 * - `Overview › Routines` cards & Mac switch
 * - Borderless 3-Tab `880x640` `Project Settings` modal (ZERO nested card boxes!)
 *
 * Strictly consumes `--vela-*` runtime theme tokens from `tokens.generated.css`.
 */

export const projectsE3Styles = {
  // Library File Explorer
  libWrap: 'relative flex-1 min-h-0 flex flex-col',
  libDragActive: 'ring-2 ring-inset ring-border-strong bg-surface-subtle/50',
  libDragBanner:
    'pointer-events-none absolute inset-x-3 bottom-12 z-30 flex items-center justify-center gap-2 py-2.5 px-3.5 rounded-[10px] border border-border-strong bg-popover backdrop-blur-[14px] shadow-popover text-[12.5px] font-medium text-ink',
  libToolbar:
    'flex-none flex items-center justify-between gap-2 pt-2.5 px-3.5 pb-2',
  libToolbarRight: 'flex items-center gap-1.5',
  libViewToggle:
    'inline-flex items-center p-[2px] rounded-[7px] bg-fill-quiet shadow-[inset_0_0_0_0.5px_var(--vela-hairline)]',
  libViewBtn:
    'grid place-items-center w-[24px] h-[22px] border-0 rounded-[5px] bg-transparent text-muted cursor-default hover:text-ink data-[active=true]:bg-paper data-[active=true]:text-ink data-[active=true]:shadow-tab',
  libAddBtn:
    'inline-flex items-center gap-1 h-[26px] px-2.5 border-0 rounded-[7px] bg-button text-on-button text-[12px] font-semibold cursor-default hover:bg-button-hover disabled:opacity-45',
  libTableHead:
    'flex-none grid grid-cols-[minmax(0,1fr)_82px_54px_22px] items-center gap-1.5 mx-2.5 mb-1 px-2 py-[5px] rounded-[7px] bg-surface-subtle text-[11.5px] font-medium text-subtle',
  libColBtn:
    'inline-flex items-center gap-[3px] p-0 border-0 bg-transparent text-inherit font-inherit text-left cursor-default hover:text-ink',
  libColBtnRight: 'justify-end justify-self-end',
  libTreeScroll:
    'flex-1 min-h-0 overflow-y-auto px-2.5 pt-0.5 pb-2.5 flex flex-col gap-px',
  libRow:
    'group relative grid grid-cols-[minmax(0,1fr)_82px_54px_22px] items-center gap-1.5 min-h-[34px] px-2 py-1 rounded-[8px] border-0 bg-transparent text-[13px] text-ink [transition:background-color_100ms_var(--vela-ease-standard)] hover:bg-menu-hover',
  libNameCell: 'flex items-center gap-1.5 min-w-0',
  libChevron:
    'inline-flex items-center justify-center size-4 flex-none text-subtle',
  libIcon: 'inline-flex items-center flex-none text-muted',
  libFname: 'min-w-0 truncate font-normal',
  libFnameFolder: 'font-medium',
  libLinkedTag:
    'flex-none font-mono text-[10px] px-[5px] py-px rounded-[4px] bg-fill-quiet text-subtle',
  libBrokenTag:
    'flex-none font-mono text-[10px] px-[5px] py-px rounded-[4px] bg-need-soft text-accent-ink',
  libDate: 'text-[11.5px] text-subtle whitespace-nowrap truncate tabular-nums',
  libSize:
    'font-mono text-[11.5px] text-subtle text-right whitespace-nowrap tabular-nums',
  libRowMore:
    'grid place-items-center size-[22px] border-0 rounded-[6px] bg-transparent text-subtle cursor-default opacity-0 [transition:opacity_100ms_var(--vela-ease-standard),background-color_100ms_var(--vela-ease-standard)] group-hover:opacity-100 focus-visible:opacity-100 data-[open=true]:opacity-100 hover:bg-sidebar-hover hover:text-ink',
  libGrid:
    'flex-1 min-h-0 overflow-y-auto px-3 pt-1 pb-3 grid grid-cols-2 gap-2 content-start',
  libGridCard:
    'p-2.5 rounded-[10px] border border-hairline bg-paper flex flex-col gap-1.5 text-left cursor-default [transition:background-color_110ms_var(--vela-ease-standard),border-color_110ms_var(--vela-ease-standard)] hover:bg-menu-hover hover:border-paper-edge',
  libGridTop: 'flex items-center justify-between gap-2 text-muted',
  libGridName: 'text-[12.5px] font-medium text-ink truncate',
  libGridMeta: 'font-mono text-[11px] text-subtle truncate tabular-nums',
  libFooter:
    'flex-none px-3.5 py-2 border-t border-t-hairline flex items-center justify-between gap-2 text-[11.5px] text-subtle tabular-nums',
  libFooterPath: 'font-mono text-[11px] truncate max-w-[240px]',

  // File Preview Dialog (720px centered)
  modalBackdrop:
    'fixed inset-0 z-50 bg-scrim flex items-center justify-center p-6',
  previewDialog:
    'w-[min(720px,calc(100vw-32px))] h-[min(640px,82vh)] rounded-dialog bg-paper border border-paper-edge shadow-dialog flex flex-col overflow-hidden',
  previewHead:
    'h-[54px] flex-none px-5 border-b border-b-hairline flex items-center justify-between gap-3',
  previewTitleWrap: 'flex items-center gap-2 min-w-0',
  previewTitle:
    'm-0 text-[15px] font-semibold tracking-[-0.015em] text-ink truncate',
  previewMetaPill:
    'flex-none px-[7px] py-0.5 rounded-[6px] bg-canvas border border-hairline font-mono text-[11px] text-muted tabular-nums',
  previewBody: 'flex-1 min-h-0 flex flex-col overflow-hidden bg-paper',

  // Routines Cards
  routinesHead: 'flex items-center justify-between gap-2 px-0.5',
  routinesLabel:
    'text-[11px] font-semibold uppercase tracking-[0.05em] text-subtle',
  routineCard:
    'px-3.5 py-2.5 rounded-[11px] border border-hairline bg-paper flex flex-col gap-1.5',
  routineTop: 'flex items-center justify-between gap-2',
  routineName: 'text-[13px] font-semibold text-ink truncate min-w-0',
  routineMeta:
    'font-mono text-[11px] text-subtle flex items-center gap-1.5 flex-wrap',
  routineActions: 'flex items-center gap-1 flex-none',

  // Compact Mono Mac Switch (exact prototype rhythm)
  macSwitch:
    'relative inline-flex w-[32px] h-[18px] flex-none items-center rounded-full border-0 p-[2px] bg-switch-track cursor-default [transition:background-color_150ms_var(--vela-ease-standard)] data-[state=checked]:bg-button disabled:opacity-45',
  macSwitchThumb:
    'block size-[14px] rounded-full bg-paper [transition:transform_150ms_var(--vela-ease-standard)] data-[state=checked]:translate-x-[14px] data-[state=checked]:bg-on-button',

  // Borderless 3-Tab Project Settings Modal (880x640, ZERO nested gray card boxes!)
  settingsDialog:
    'w-[min(880px,calc(100vw-32px))] h-[min(640px,88vh)] rounded-dialog bg-paper border border-paper-edge shadow-dialog flex overflow-hidden',
  settingsNav:
    'w-[196px] flex-none bg-sidebar border-r border-r-hairline pt-[18px] px-2.5 pb-4 flex flex-col gap-0.5',
  settingsNavLabel: 'px-2.5 pb-2.5 text-[12px] font-medium text-subtle',
  settingsNavBtn:
    'flex items-center gap-2 w-full min-h-[30px] px-2.5 border-0 rounded-[8px] bg-transparent text-ink text-[13px] text-left cursor-default [transition:background-color_120ms_var(--vela-ease-standard)] hover:bg-sidebar-hover data-[active=true]:bg-nav-selected data-[active=true]:text-on-nav-selected data-[active=true]:font-semibold',
  settingsBody: 'flex-1 min-w-0 relative flex flex-col bg-paper',
  // Strictly NO bottom border line under the Settings heading!
  settingsHead:
    'h-[56px] flex-none pl-9 pr-5 flex items-center justify-between gap-3',
  settingsHeading: 'm-0 text-[16px] font-semibold tracking-[-0.015em] text-ink',
  settingsContent:
    'flex-1 min-h-0 overflow-y-auto px-9 pt-1 pb-7 flex flex-col',
  setSection:
    'py-[18px] first:pt-0.5 flex flex-col gap-4 border-t border-t-hairline first:border-t-0',
  setSectionHead: 'flex items-center justify-between gap-3',
  setSectionTitle: 'text-[13.5px] font-semibold text-ink',
  setRow: 'flex items-center justify-between gap-5',
  setRowInfo: 'flex-1 min-w-0',
  setRowTitle: 'text-[13.5px] font-medium text-ink leading-[1.35]',
  setRowDesc: 'mt-0.5 text-[12.5px] text-subtle leading-[1.45]',
  setFieldBlock: 'flex flex-col gap-2',
  setInput:
    'w-[248px] flex-none h-[34px] px-[11px] rounded-[9px] border border-paper-edge bg-canvas text-ink text-[13px] outline-none [transition:border-color_120ms_var(--vela-ease-standard),box-shadow_120ms_var(--vela-ease-standard)] focus:border-border-strong focus:shadow-[0_0_0_3px_var(--vela-focus-ring)]',
  setTextarea:
    'w-full min-h-[92px] px-[13px] py-[11px] rounded-[10px] border border-paper-edge bg-canvas text-ink text-[13px] leading-[1.55] resize-y outline-none [transition:border-color_120ms_var(--vela-ease-standard),box-shadow_120ms_var(--vela-ease-standard)] focus:border-border-strong focus:shadow-[0_0_0_3px_var(--vela-focus-ring)]',
  setTextareaMono: 'font-mono text-[12.5px] min-h-[126px]',
  setCharCount: 'text-right font-mono text-[11px] text-subtle tabular-nums',
  setFlatList: 'flex flex-col',
  setFlatRow:
    'flex items-center justify-between gap-3 min-h-[44px] py-[9px] px-1 border-0 border-b border-b-hairline first:border-t first:border-t-hairline bg-transparent text-left w-full [transition:background-color_100ms_var(--vela-ease-standard)]',
  setFlatRowClickable:
    'px-2 -mx-2 w-[calc(100%+16px)] rounded-[8px] cursor-default hover:bg-menu-hover',
  memFileLink:
    'font-mono text-[13px] font-medium text-ink underline underline-offset-[3px] decoration-hairline',
  memSubLabel: 'text-[12px] font-medium text-subtle -mb-2',
  memQuickBar: 'mt-auto pt-3 px-9 pb-[18px] flex-none bg-paper',
  memQuickBox:
    'flex items-center gap-2 h-[40px] pl-3.5 pr-1.5 rounded-full bg-canvas border border-paper-edge [transition:border-color_120ms_var(--vela-ease-standard),box-shadow_120ms_var(--vela-ease-standard)] focus-within:border-border-strong focus-within:shadow-[0_0_0_3px_var(--vela-focus-ring)]',
  memQuickInput:
    'flex-1 min-w-0 border-0 outline-none bg-transparent text-ink text-[13px] placeholder:text-subtle',
  memQuickSend:
    'grid place-items-center size-[28px] border-0 rounded-full bg-fill-quiet text-muted flex-none cursor-default hover:bg-button hover:text-on-button disabled:opacity-40',
  memBackBtn:
    'border-0 py-1 px-2 -ml-2 rounded-[7px] bg-transparent text-muted text-[13px] font-medium inline-flex items-center gap-1.5 self-start cursor-default hover:bg-menu-hover hover:text-ink',
  memDocTitle: 'm-0 mt-1 text-[18px] font-semibold tracking-[-0.02em] text-ink',
  memDocMeta: 'font-mono text-[12px] text-subtle',
  btnDangerOutline:
    'inline-flex items-center justify-center h-[32px] px-[13px] rounded-[8px] border border-need-ring bg-transparent text-accent-ink text-[12.5px] font-medium cursor-default hover:bg-need-soft disabled:opacity-45',
  pairPill:
    'inline-flex items-center gap-2 py-[5px] px-2.5 rounded-[8px] bg-canvas border border-hairline text-[12px] text-ink',
  hostPill:
    'px-1.5 py-px rounded-[5px] bg-fill-quiet border border-hairline font-mono text-[10.5px] text-muted flex-none',
} as const
