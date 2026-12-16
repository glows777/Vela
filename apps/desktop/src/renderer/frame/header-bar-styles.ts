import '../../styles/primitives-chrome.css'

/* A macOS 26 unified toolbar: title over a quiet subtitle, actions grouped in one glass capsule. */
export const styles = {
  bar: 'vela-header-bar flex flex-none items-center gap-[10px] h-[var(--vela-header-height)] py-0 pr-3 pl-5 bg-canvas app-drag data-[sidebar-collapsed=true]:data-[mac=true]:pl-[84px]',
  noDrag: 'app-no-drag',
  titles: 'flex flex-auto flex-col justify-center gap-px min-w-0',
  title:
    'max-w-full [min-inline-size:min(100%,4ch)] m-0 text-ink text-[15px] font-semibold tracking-[-0.01em] leading-[1.2] truncate',
  subtitle:
    'vela-header-subtitle flex items-baseline min-w-0 text-muted text-[11px] leading-[1.3] whitespace-nowrap',
  breadcrumb: 'flex-none',
  tag: 'flex-none',
  path: 'flex-[0_1_auto] [min-inline-size:6ch] truncate',
  switcher: 'flex-[0_1_auto] min-w-0 max-w-[260px] -ml-[6px] app-no-drag',
  titleSelect: 'pl-[6px] text-ink text-[15px] font-semibold',
  right: 'flex flex-none items-center gap-2 ml-auto app-no-drag',
  group:
    'vela-header-group flex items-center gap-[2px] p-[2px] rounded-[var(--vela-radius-pill)]',
  toggle:
    'vela-header-toggle h-[28px] border-0 rounded-[var(--vela-radius-pill)] bg-transparent text-muted [transition:background-color_120ms_var(--vela-ease-standard),color_120ms_var(--vela-ease-standard)] hover:bg-fill-quiet hover:text-ink active:bg-sidebar-selected active:text-ink aria-pressed:bg-sidebar-selected aria-pressed:text-ink',
  toggleCount: 'vela-header-toggle-count',
  panelCount:
    'text-[length:var(--vela-text-xs)] font-medium tabular-nums leading-none',
  history:
    'inline-flex gap-[6px] items-center bg-fill-quiet border-0 text-ink h-[28px] rounded-[var(--vela-radius-pill)] px-[11px] text-[length:var(--vela-text-xs)] font-medium whitespace-nowrap hover:bg-sidebar-selected',
} as const
