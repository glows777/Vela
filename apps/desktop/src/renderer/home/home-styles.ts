export const styles = {
  page: 'flex flex-1 flex-col min-w-0 min-h-0',
  scroll:
    'flex-1 min-h-0 overflow-y-auto pt-[clamp(24px,9vh,96px)] px-[28px] pb-[48px]',
  column:
    'flex flex-col gap-[28px] w-full max-w-[clamp(560px,48%,680px)] mx-auto',
  hero: 'flex flex-col items-center gap-[6px] text-center',
  portrait: 'block w-[196px] h-[156px] mb-[4px] text-teal',
  heroTitle:
    'm-0 text-ink text-[24px] font-bold tracking-[-0.025em] leading-[1.2] text-balance',
  heroMeta: 'm-0 text-muted text-[length:var(--vela-text-sm)]',
  section: 'flex flex-col gap-[8px]',
  sectionBar: 'flex items-center gap-[6px]',
  label:
    'm-0 pl-[2px] text-muted text-[length:var(--vela-text-xs)] font-semibold',
  visuallyHidden: 'sr-only',
  count:
    'inline-flex items-center justify-center min-w-[17px] h-[17px] px-[5px] rounded-[var(--vela-radius-pill)] bg-accent-ink text-on-accent text-[11px] font-semibold tabular-nums',
  recentCount: 'text-subtle text-[length:var(--vela-text-xs)] tabular-nums',
  sectionToggle:
    'ml-auto py-[2px] px-[7px] border-0 rounded-[var(--vela-radius-sm)] bg-transparent text-teal text-[length:var(--vela-text-xs)] font-medium cursor-default transition-[background-color] duration-[120ms] ease-standard hover:bg-fill-quiet hover:text-ink',
  emptyLine:
    'm-0 pt-[2px] px-[2px] pb-0 text-subtle text-[length:var(--vela-text-sm)]',
  group:
    'flex flex-col m-0 p-0 overflow-hidden list-none rounded-paper bg-paper shadow-[0_0_0_0.5px_var(--vela-hairline)]',
  groupItem: 'vela-home-group-item relative',
  needs: 'flex flex-col gap-[8px] m-0 p-0 list-none',
  attention:
    'group/attention flex items-center gap-[12px] w-full border-0 text-ink text-left transition-[background-color] duration-[120ms] ease-standard py-[10px] pr-[12px] pl-[14px] rounded-paper bg-paper shadow-[0_0_0_0.5px_var(--vela-hairline)] hover:bg-sidebar-hover active:bg-sidebar-selected',
  row: 'flex items-center gap-[12px] w-full border-0 bg-transparent text-ink text-left transition-[background-color] duration-[120ms] ease-standard min-h-[48px] py-[7px] px-[14px] hover:bg-sidebar-hover active:bg-sidebar-selected',
  face: 'flex-none w-[26px] h-[26px] rounded-[var(--vela-radius-round)] bg-nav-selected object-cover',
  agentBadge:
    'grid flex-none place-items-center w-[26px] h-[26px] rounded-[var(--vela-radius-round)] bg-fill-quiet text-teal',
  what: 'flex flex-auto flex-col gap-[2px] min-w-0',
  attentionTitle:
    'overflow-hidden text-ink text-[length:var(--vela-text-sm)] font-semibold text-ellipsis whitespace-nowrap',
  attentionMeta:
    'overflow-hidden text-muted text-[length:var(--vela-text-xs)] text-ellipsis whitespace-nowrap',
  go: 'inline-flex flex-none items-center h-[26px] px-[14px] rounded-[var(--vela-radius-pill)] bg-button text-on-button text-[length:var(--vela-text-xs)] font-semibold group-active/attention:bg-button-active',
  dot: 'flex-none w-[8px] h-[8px] rounded-[var(--vela-radius-round)]',
  dotWaiting: 'bg-accent shadow-[0_0_0_3px_var(--vela-need-soft)]',
  dotRunning:
    'bg-live-dot animate-[vela-live-pulse_var(--vela-duration-pulse)_var(--vela-ease-in-out)_infinite] motion-reduce:animate-none',
  dotUnread: 'bg-teal',
  dotIdle: 'bg-line',
  rowBody: 'flex flex-auto flex-col gap-[2px] min-w-0',
  rowTitle:
    'min-w-0 overflow-hidden text-ink text-[length:var(--vela-text-sm)] font-medium text-ellipsis whitespace-nowrap',
  time: 'flex-none text-subtle text-[length:var(--vela-text-xs)] tabular-nums',
  meta: 'overflow-hidden text-subtle text-[length:var(--vela-text-xs)] text-ellipsis whitespace-nowrap',
  dock: 'flex-none [&_form:not(:has(:focus-visible))]:shadow-[0_1px_3px_rgba(12,30,30,0.05),0_14px_34px_-14px_rgba(12,30,30,0.12),0_0_0_0.5px_rgba(12,30,30,0.09)] dark:[&_form:not(:has(:focus-visible))]:shadow-[0_14px_38px_-12px_rgba(0,0,0,0.58),0_0_0_0.5px_rgba(230,242,236,0.11),inset_0_1px_0_rgba(255,255,255,0.05)] hc:[&_form:not(:has(:focus-visible))]:shadow-[0_0_0_1px_var(--vela-border-strong)]',
  dockInner: 'flex flex-col gap-[8px] w-full',
  error: 'm-0 text-accent-ink text-[length:var(--vela-text-sm)]',
} as const
