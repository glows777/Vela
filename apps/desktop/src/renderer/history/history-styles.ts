export const styles = {
  overlay: 'fixed inset-0 bg-scrim z-50',
  history:
    'vela-history fixed top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 z-[51] w-[min(628px,calc(100vw-28px))] h-[min(640px,calc(100dvh-40px))] flex flex-col overflow-clip outline-none bg-paper text-ink rounded-dialog shadow-dialog text-[length:var(--vela-text-sm)] data-[calendar=true]:w-[min(864px,calc(100vw-28px))] motion-safe:animate-[vela-history-enter_190ms_var(--vela-ease-standard)]',
  header: 'vela-history-header',
  modes: 'ml-auto flex-none',
  icon: 'vela-history-icon',
  finder:
    'flex items-center px-[20px] pt-0 pb-[14px] gap-[10px] [&_.vela-history-source]:w-auto [&_.vela-history-source]:h-[35px] [&_.vela-history-source]:rounded-[10px] [&_.vela-history-source]:font-medium',
  field: 'vela-history-field',
  source: 'vela-history-source w-auto h-[35px] rounded-[10px] font-medium',
  body: 'flex min-h-0 flex-1',
  results: 'vela-history-results',
  result: 'vela-history-result',
  text: 'vela-history-text',
  footer: 'vela-history-footer',
  loading:
    'p-[18px] text-center text-muted animate-[vela-history-show-loading_1ms_250ms_backwards]',
  empty: 'vela-history-empty',
  calendar: 'vela-history-calendar',
  monthHead: 'vela-history-month-head',
  grid: 'vela-history-grid',
  weekday: 'text-[11px] h-[22px] text-muted leading-[22px]',
  date: 'vela-history-date',
  outside: 'vela-history-outside',
  dots: 'vela-history-dots',
  ranges: 'vela-history-ranges',
} as const
