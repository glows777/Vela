export const styles = {
  page: 'w-full h-full overflow-y-auto pt-[clamp(20px,4vh,36px)] px-[36px] pb-[72px] bg-canvas [@media(width<=900px)]:px-[20px]',
  column: 'flex flex-col gap-0 w-full max-w-[902px] mx-auto',
  title: 'sr-only',
  body: 'grid grid-cols-[206px_minmax(0,1fr)] gap-[32px] items-start [@media(width<=900px)]:grid-cols-[minmax(0,1fr)] [@media(width<=900px)]:gap-[var(--vela-space-4)]',
  rail: 'sticky top-0 flex flex-col gap-[14px] [@media(width<=900px)]:static [@media(width<=900px)]:gap-[10px]',
  searchWrap: 'relative flex items-center',
  searchIcon: 'pointer-events-none absolute left-[9px] inline-flex text-subtle',
  searchInput:
    'w-full h-[31px] pl-[29px] pr-[36px] rounded-[8px] border-[0.5px] border-paper-edge bg-paper text-ink text-[12.5px] outline-none placeholder:text-subtle transition-[border-color,box-shadow] duration-[120ms] ease-standard focus-visible:border-border-strong focus-visible:shadow-[0_0_0_3px_var(--vela-focus-ring)] selectable',
  searchKbd:
    'pointer-events-none absolute right-[7px] px-[4px] py-[1px] rounded-[4px] bg-fill-quiet text-subtle font-mono text-[10px] leading-[1.3]',
  searchClear:
    'absolute right-[5px] grid size-[20px] place-items-center rounded-[5px] border-0 bg-transparent text-subtle cursor-default transition-[background-color,color] duration-[110ms] ease-standard hover:bg-fill-quiet hover:text-ink',
  nav: 'flex flex-col gap-[14px] [@media(width<=900px)]:flex-row [@media(width<=900px)]:gap-[4px] [@media(width<=900px)]:overflow-x-auto [@media(width<=900px)]:[scrollbar-width:none] [@media(width<=900px)]:[&::-webkit-scrollbar]:hidden',
  navCluster:
    'flex flex-col gap-[2px] [@media(width<=900px)]:flex-row [@media(width<=900px)]:items-center [@media(width<=900px)]:gap-[2px]',
  navClusterLabel:
    'px-[9px] pb-[4px] text-[11px] font-semibold tracking-[0.01em] text-subtle [@media(width<=900px)]:hidden',
  navPill:
    'bg-nav-selected dark:shadow-[inset_0_0_0_0.5px_var(--vela-nav-selected-edge)]',
  navRow:
    'group/nav-row relative flex items-center gap-[9px] min-h-[31px] px-[9px] border-0 rounded-[8px] bg-transparent text-muted text-[13px] font-[450] text-left cursor-default transition-[background-color,color] duration-[120ms] ease-standard hover:not-aria-[current=page]:bg-sidebar-hover hover:not-aria-[current=page]:text-ink aria-[current=page]:bg-transparent aria-[current=page]:text-on-nav-selected aria-[current=page]:font-semibold [@media(width<=900px)]:flex-none [@media(width<=900px)]:gap-[6px] [@media(width<=900px)]:px-[8px] [@media(width<=900px)]:text-[length:var(--vela-text-xs)] [@media(width<=900px)]:whitespace-nowrap',
  navIcon:
    'relative z-[1] inline-flex flex-none text-muted transition-colors duration-[120ms] ease-standard group-hover/nav-row:text-ink group-aria-[current=page]/nav-row:text-on-nav-selected',
  panel: 'flex flex-col gap-[10px] min-w-0',
  panelHead: 'flex items-start justify-between gap-[var(--vela-space-4)]',
  heading: 'flex flex-col gap-[4px] min-w-0',
  title2:
    'flex flex-col gap-[8px] m-0 text-ink text-[21px] font-semibold tracking-[-0.025em] leading-[1.2] text-balance',
  groupLabel:
    'mt-[14px] mx-0 mb-[-2px] pl-[2px] text-muted text-[length:var(--vela-text-xs)] font-semibold',
  groupHeadRow:
    'flex items-center justify-between gap-3 mt-[14px] mb-[-2px] px-[2px]',
  note: 'm-0 text-subtle text-[length:var(--vela-text-sm)] leading-[1.45]',
  rows: 'm-0 overflow-hidden rounded-paper bg-paper shadow-[0_0_0_0.5px_var(--vela-hairline)]',
  chats:
    'list-none m-0 p-0 [&_li]:flex [&_li]:items-center [&_li]:justify-between [&_li]:gap-[var(--vela-space-2)] [&_li]:py-[8px] [&_li]:px-[14px] [&_li]:wrap-anywhere [&_li+li]:border-t-[0.5px] [&_li+li]:border-t-hairline',
  card: 'overflow-hidden rounded-paper bg-paper shadow-[0_0_0_0.5px_var(--vela-hairline)]',
  cardForm: 'p-[14px]',
  cardRow:
    'vela-settings-card-row flex items-center justify-between gap-[var(--vela-space-4)] min-h-[48px] py-[10px] px-[16px] transition-colors duration-[180ms] ease-calm [&+.vela-settings-card-row]:border-t-[0.5px] [&+.vela-settings-card-row]:border-t-hairline data-[search-hit=true]:bg-live-soft',
  disclosureWrap:
    'vela-settings-card-row [&+.vela-settings-card-row]:border-t-[0.5px] [&+.vela-settings-card-row]:border-t-hairline transition-colors duration-[180ms] ease-calm data-[search-hit=true]:bg-live-soft',
  disclosureTrigger:
    'w-full flex items-center justify-between gap-[var(--vela-space-4)] min-h-[48px] py-[10px] px-[16px] border-0 bg-transparent text-left cursor-default transition-colors duration-[110ms] ease-standard hover:bg-menu-hover',
  disclosureBody:
    'border-t-[0.5px] border-t-hairline bg-surface-subtle px-[16px] py-[12px]',
  disclosureChevron:
    'inline-flex flex-none text-subtle transition-transform duration-[180ms] ease-spring data-[open=true]:rotate-90',
  rowControl: 'flex-none w-[208px]',
  rowSwitch: 'flex-row-reverse justify-between w-full',
  cardMain: 'flex flex-1 flex-col gap-[2px] min-w-0',
  cardTitle:
    'flex flex-wrap items-center gap-[var(--vela-space-2)] text-ink text-[13.5px] font-medium leading-[1.35]',
  cardSub:
    'text-subtle text-[length:var(--vela-text-xs)] leading-[1.42] wrap-anywhere',
  monoPath: 'text-ink font-mono text-[12px] wrap-anywhere',
  badge:
    'inline-flex items-center py-[1px] px-[7px] border-0 rounded-[var(--vela-radius-pill)] bg-surface-subtle text-muted text-[11px] font-medium',
  badgeDefault:
    'bg-nav-selected text-on-nav-selected font-semibold dark:shadow-[inset_0_0_0_0.5px_var(--vela-nav-selected-edge)]',
  statusInline:
    'inline-flex items-center gap-[6px] text-[12px] text-muted whitespace-nowrap',
  statusDot: 'size-[6px] flex-none rounded-full',
  credList: 'flex flex-wrap gap-[6px] mt-[4px]',
  credItem:
    'py-[2px] px-[7px] border border-line rounded-[var(--vela-radius-sm)] bg-canvas text-muted font-mono text-[11px]',
  rowActions: 'flex items-center gap-[6px] flex-none',
  error: 'm-0 text-accent-ink text-[length:var(--vela-text-sm)] wrap-anywhere',
  microFeedback:
    'm-0 text-live-dot text-[length:var(--vela-text-xs)] font-medium',
  searchHitRow:
    'vela-settings-search-hit w-full flex items-center justify-between gap-[var(--vela-space-4)] py-[11px] px-[16px] border-0 bg-transparent text-left cursor-default transition-colors duration-[110ms] ease-standard hover:bg-menu-hover [&+.vela-settings-search-hit]:border-t-[0.5px] [&+.vela-settings-search-hit]:border-t-hairline',
  searchBreadcrumb: 'text-[11px] font-medium text-subtle',
  modalBody: 'flex flex-col gap-[var(--vela-space-3)]',
  codeArea:
    'w-full py-[8px] px-[10px] border-[0.5px] border-border-strong rounded-[var(--vela-radius-md)] bg-canvas text-ink font-mono text-[12px] leading-[1.45] resize-y',
  tileSection: 'flex flex-col gap-[6px]',
  tileLabel: 'text-ink text-[length:var(--vela-text-sm)] font-semibold',
  tileGrid: 'grid grid-cols-[repeat(auto-fill,minmax(175px,1fr))] gap-[8px]',
  modalActions: 'flex justify-end gap-[var(--vela-space-2)] mt-[4px]',
} as const
