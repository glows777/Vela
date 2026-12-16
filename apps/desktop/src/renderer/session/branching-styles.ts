import '../../styles/primitives-chrome.css'

export const styles = {
  actions:
    'vela-branch-actions flex items-center gap-[6px] flex-wrap text-[length:var(--vela-text-xs)] text-muted mt-1 mb-3 [transition:opacity_140ms_var(--vela-ease-standard)] [&_button]:inline-grid [&_button]:place-items-center [&_button]:py-1 [&_button]:px-2 [&_button]:border-0 [&_button]:rounded-[var(--vela-radius-md)] [&_button]:bg-transparent [&_button]:text-inherit [&_button:disabled]:opacity-[0.55] [&_button:disabled]:cursor-default [&_button:hover:not(:disabled)]:bg-fill-quiet [&_button:hover:not(:disabled)]:text-ink',
  branchCount: 'tabular-nums px-[2px]',
  choices:
    'grid gap-1 max-h-[45vh] overflow-auto [&_button]:grid [&_button]:text-start [&_button]:border-0 [&_button]:bg-transparent [&_button]:text-inherit [&_button]:cursor-default [&_button]:rounded-[var(--vela-radius-md)] [&_button]:py-1 [&_button]:px-2 [&_button:hover]:bg-menu-hover [&_button[aria-pressed=true]]:text-teal [&_button[aria-pressed=true]]:bg-menu-hover',
  tree: 'vela-branch-tree flex-1 min-h-0 overflow-auto p-3',
  treeRow: 'vela-branch-tree-row flex items-start gap-1 min-w-0',
  treeNode:
    'vela-branch-tree-node grid text-start border-0 bg-transparent text-inherit cursor-default rounded-[var(--vela-radius-md)] py-1 px-2 hover:bg-menu-hover disabled:opacity-[0.55] disabled:cursor-default aria-[current=step]:text-teal aria-[current=step]:bg-menu-hover',
  treeText:
    'line-clamp-2 text-[length:var(--vela-text-xs)] leading-[1.45] wrap-break-word',
  bookmarkTrigger:
    'vela-branch-bookmark-trigger grid flex-none place-items-center size-6 mt-[2px] p-0 border-0 rounded-control bg-transparent text-muted [transition:opacity_var(--vela-duration-micro)_var(--vela-ease-standard),background-color_var(--vela-duration-micro)_var(--vela-ease-standard),color_var(--vela-duration-micro)_var(--vela-ease-standard)] [&:hover:not(:disabled)]:bg-fill-quiet [&:hover:not(:disabled)]:text-ink',
  bookmarkChip:
    'inline-flex items-center gap-1 justify-self-start max-w-full min-h-[22px] ms-2 py-[2px] px-2 border border-line rounded-[var(--vela-radius-pill)] bg-fill-quiet text-teal text-[11px] font-medium disabled:opacity-40 [&_span]:truncate [&:hover:not(:disabled)]:border-border-strong [&:hover:not(:disabled)]:text-ink',
} as const
