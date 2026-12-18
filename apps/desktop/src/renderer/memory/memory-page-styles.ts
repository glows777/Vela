export const styles = {
  page: 'w-full h-full overflow-y-auto pt-[clamp(24px,8vh,80px)] px-[28px] pb-[48px] bg-canvas',
  column: 'flex flex-col gap-[24px] w-full max-w-[920px] mx-auto',
  headControls: 'flex items-center gap-[var(--vela-space-2)] ml-auto',
  filterBar:
    'flex items-center gap-[var(--vela-space-4)] flex-wrap pb-[var(--vela-space-3)] border-b border-b-line',
  searchWrap: 'relative flex items-center flex-[1_1_220px] max-w-[300px]',
  searchIcon: 'absolute left-[10px] text-subtle pointer-events-none',
  searchInput:
    'w-full h-[var(--vela-control-xs)] pr-[10px] pl-[30px] border border-paper-edge rounded-control bg-canvas text-ink text-[length:var(--vela-text-sm)] placeholder:text-subtle',
  tabs: 'flex items-center gap-[2px] flex-wrap',
  tab: "relative h-[var(--vela-control-xs)] px-[10px] border-0 rounded-control bg-transparent text-muted text-[length:var(--vela-text-xs)] font-medium hover:text-ink hover:bg-menu-hover aria-selected:text-ink aria-selected:font-semibold aria-selected:after:content-[''] aria-selected:after:absolute aria-selected:after:left-[10px] aria-selected:after:right-[10px] aria-selected:after:bottom-[-13px] aria-selected:after:h-[2px] aria-selected:after:rounded-[2px] aria-selected:after:bg-ink",
  lintNote:
    'py-[10px] px-[14px] border border-paper-edge rounded-paper bg-note-paper text-note-ink text-[length:var(--vela-text-xs)] leading-[1.45]',
  lintList: 'mt-[4px] mb-0 pl-[18px] list-disc',
  error: 'm-0 text-accent-ink text-[length:var(--vela-text-sm)]',
  grid: 'grid grid-cols-[minmax(240px,280px)_minmax(0,1fr)] gap-[var(--vela-space-4)] items-start [@media(width<=780px)]:grid-cols-[minmax(0,1fr)]',
  card: 'overflow-hidden rounded-paper bg-paper shadow-[0_0_0_0.5px_var(--vela-hairline)]',
  noteList: 'flex flex-col max-h-[520px] m-0 p-0 list-none overflow-y-auto',
  noteListItem:
    'vela-mem-note-item [&+.vela-mem-note-item]:border-t-[0.5px] [&+.vela-mem-note-item]:border-t-hairline',
  noteItem:
    'group/note flex flex-col gap-[3px] w-full py-[10px] px-[14px] border-0 bg-transparent text-ink text-left hover:bg-menu-hover aria-[current=true]:bg-nav-selected aria-[current=true]:dark:shadow-[inset_0_0_0_0.5px_var(--vela-nav-selected-edge)]',
  noteTitle:
    'font-mono text-[length:var(--vela-text-xs)] font-semibold text-ink overflow-hidden text-ellipsis whitespace-nowrap group-aria-[current=true]/note:text-on-nav-selected',
  noteMeta:
    'text-[11px] text-subtle tabular-nums group-aria-[current=true]/note:text-on-nav-selected-hint',
  noteDesc:
    'text-[length:var(--vela-text-xs)] text-muted overflow-hidden text-ellipsis whitespace-nowrap group-aria-[current=true]/note:text-on-nav-selected-hint',
  emptyRow: 'py-[16px] px-[14px] text-muted text-[length:var(--vela-text-sm)]',
  editorHead:
    'flex items-center justify-between gap-[var(--vela-space-3)] py-[12px] px-[14px] border-b border-b-line',
  editorEyebrow:
    'text-[length:var(--vela-text-xs)] font-semibold text-subtle mb-[2px]',
  editorTitle:
    'font-mono text-[length:var(--vela-text-sm)] font-semibold text-ink',
  editorActions: 'flex items-center gap-[var(--vela-space-2)]',
  metaGrid:
    'grid grid-cols-[minmax(0,1fr)_150px] gap-[var(--vela-space-2)] py-[12px] px-[14px] border-b border-b-line',
  metaFull: 'col-span-full',
  metaInput:
    'w-full h-[var(--vela-control-xs)] px-[10px] border border-paper-edge rounded-control bg-canvas text-ink text-[length:var(--vela-text-sm)]',
  textarea:
    'w-full min-h-[260px] p-[14px] border-0 bg-transparent text-ink font-mono text-[12.5px] leading-[1.6] resize-y focus:outline-none focus-visible:[outline:var(--vela-focus-ring)] focus-visible:outline-offset-[-2px]',
  editorFoot:
    'flex items-center justify-between gap-[var(--vela-space-2)] py-[8px] px-[14px] border-t border-t-line text-muted text-[11.5px]',
} as const
