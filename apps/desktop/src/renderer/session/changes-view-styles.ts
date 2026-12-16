import '../../styles/primitives-chrome.css'

export const styles = {
  changes:
    'vela-changes flex flex-1 flex-col min-h-0 gap-[var(--vela-space-2)] p-[var(--vela-space-3)] overflow-hidden text-[length:var(--vela-text-xs)]',
  tools:
    'vela-changes-tools flex items-center justify-between gap-[var(--vela-space-2)]',
  tabs: 'flex-none mt-1 mx-3 mb-0 [&_button]:flex-1 [&_button]:justify-center',
  content:
    'data-[state=active]:flex data-[state=active]:flex-col data-[state=active]:flex-1 data-[state=active]:min-h-0 data-[state=active]:mt-0',
  files:
    'vela-changes-files flex-none max-h-[28%] overflow-auto m-0 p-0 list-none',
  path: 'truncate',
  stats: 'vela-changes-stats flex-none tabular-nums',
  detail: 'flex-1 min-h-0 flex flex-col gap-[6px] border-t border-t-line pt-2',
  fileName: 'flex-none font-mono wrap-anywhere',
  patch:
    'flex-1 min-h-0 m-0 overflow-auto py-2 px-0 bg-code border border-line rounded-inner select-text cursor-text font-mono text-[12px] leading-[1.55] [&_code]:select-text [&_code]:cursor-text [&_code]:font-mono [&_code]:text-[12px] [&_code]:leading-[1.55] [&_code]:block [&_code]:min-w-max',
  diffLine: 'inline-block min-w-full py-0 px-[10px]',
  diffAdd: 'bg-live-soft text-live',
  diffDel: 'bg-accent-soft text-accent-ink',
  diffHunk: 'bg-fill-quiet text-teal',
} as const
