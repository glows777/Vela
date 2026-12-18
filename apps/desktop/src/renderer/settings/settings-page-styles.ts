export const styles = {
  page: 'w-full h-full overflow-y-auto pt-[clamp(20px,5vh,48px)] px-[28px] pb-[48px] bg-canvas [@media(width<=900px)]:px-[20px]',
  column: 'flex flex-col gap-0 w-full max-w-[860px] mx-auto',
  title: 'sr-only',
  body: 'grid grid-cols-[184px_minmax(0,1fr)] gap-[32px] items-start [@media(width<=900px)]:grid-cols-[minmax(0,1fr)] [@media(width<=900px)]:gap-[var(--vela-space-4)]',
  nav: 'flex flex-col gap-[2px] [@media(width<=900px)]:flex-row [@media(width<=900px)]:gap-[2px] [@media(width<=900px)]:overflow-x-auto [@media(width<=900px)]:[scrollbar-width:none] [@media(width<=900px)]:[&::-webkit-scrollbar]:hidden',
  navPill:
    'bg-nav-selected dark:shadow-[inset_0_0_0_0.5px_var(--vela-nav-selected-edge)]',
  navRow:
    'group/nav-row relative flex items-center gap-[9px] min-h-[32px] px-[8px] border-0 rounded-[8px] bg-transparent text-ink text-[length:var(--vela-text-sm)] text-left transition-[background-color,color] duration-[120ms] ease-standard hover:not-aria-[current=page]:bg-sidebar-hover aria-[current=page]:bg-transparent aria-[current=page]:text-on-nav-selected aria-[current=page]:font-semibold [@media(width<=900px)]:flex-none [@media(width<=900px)]:gap-[6px] [@media(width<=900px)]:px-[8px] [@media(width<=900px)]:text-[length:var(--vela-text-xs)] [@media(width<=900px)]:whitespace-nowrap',
  navIcon:
    'relative z-[1] inline-flex flex-none text-teal group-aria-[current=page]/nav-row:text-inherit',
  panel: 'flex flex-col gap-[10px] min-w-0',
  panelHead: 'flex items-start justify-between gap-[var(--vela-space-4)]',
  heading: 'flex flex-col gap-[6px]',
  title2:
    'flex flex-col gap-[8px] m-0 text-ink text-[22px] font-bold tracking-[-0.025em] leading-[1.2] text-balance',
  groupLabel:
    'mt-[14px] mx-0 mb-[-2px] pl-[2px] text-muted text-[length:var(--vela-text-xs)] font-semibold',
  note: 'm-0 text-muted text-[length:var(--vela-text-sm)]',
  rows: 'm-0 overflow-hidden rounded-paper bg-paper shadow-[0_0_0_0.5px_var(--vela-hairline)]',
  chats:
    'list-none m-0 p-0 [&_li]:flex [&_li]:items-center [&_li]:justify-between [&_li]:gap-[var(--vela-space-2)] [&_li]:py-[8px] [&_li]:px-[14px] [&_li]:wrap-anywhere [&_li+li]:border-t-[0.5px] [&_li+li]:border-t-hairline',
  card: 'overflow-hidden rounded-paper bg-paper shadow-[0_0_0_0.5px_var(--vela-hairline)]',
  cardForm: 'p-[14px]',
  cardRow:
    'vela-settings-card-row flex items-center justify-between gap-[var(--vela-space-4)] min-h-[44px] py-[9px] px-[14px] [&+.vela-settings-card-row]:border-t-[0.5px] [&+.vela-settings-card-row]:border-t-hairline',
  rowControl: 'flex-none w-[180px]',
  rowSwitch: 'flex-row-reverse justify-between w-full',
  cardMain: 'flex flex-1 flex-col gap-[3px] min-w-0',
  cardTitle:
    'flex items-center gap-[var(--vela-space-2)] text-ink text-[length:var(--vela-text-sm)] font-normal',
  cardSub:
    'text-subtle text-[length:var(--vela-text-xs)] leading-[1.4] wrap-anywhere',
  monoPath: 'text-ink font-mono text-[12px] wrap-anywhere',
  badge:
    'inline-flex items-center py-[1px] px-[7px] border-0 rounded-[var(--vela-radius-pill)] bg-surface-subtle text-muted text-[11px] font-medium',
  badgeDefault:
    'bg-nav-selected text-on-nav-selected font-semibold dark:shadow-[inset_0_0_0_0.5px_var(--vela-nav-selected-edge)]',
  credList: 'flex flex-wrap gap-[6px] mt-[4px]',
  credItem:
    'py-[2px] px-[7px] border border-line rounded-[var(--vela-radius-sm)] bg-canvas text-muted font-mono text-[11px]',
  rowActions: 'flex items-center gap-[4px] flex-none',
  error: 'm-0 text-accent-ink text-[length:var(--vela-text-sm)]',
  microFeedback:
    'm-0 text-live-dot text-[length:var(--vela-text-sm)] font-medium',
  modalBody: 'flex flex-col gap-[var(--vela-space-3)]',
  codeArea:
    'w-full py-[8px] px-[10px] border-[0.5px] border-border-strong rounded-[var(--vela-radius-md)] bg-canvas text-ink font-mono text-[12px] leading-[1.45] resize-y',
  tileSection: 'flex flex-col gap-[6px]',
  tileLabel: 'text-ink text-[length:var(--vela-text-sm)] font-semibold',
  tileGrid: 'grid grid-cols-[repeat(auto-fill,minmax(175px,1fr))] gap-[8px]',
  modalActions: 'flex justify-end gap-[var(--vela-space-2)] mt-[4px]',
} as const
