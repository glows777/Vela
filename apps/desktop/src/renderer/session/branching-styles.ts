export const styles = {
  choices:
    'grid gap-1 max-h-[45vh] overflow-auto [&_button]:grid [&_button]:text-start [&_button]:border-0 [&_button]:bg-transparent [&_button]:text-inherit [&_button]:cursor-default [&_button]:rounded-[var(--vela-radius-md)] [&_button]:py-1 [&_button]:px-2 [&_button:hover]:bg-menu-hover [&_button[aria-pressed=true]]:text-teal [&_button[aria-pressed=true]]:bg-menu-hover',
  tree: 'vela-branch-tree flex-1 min-h-0 overflow-auto p-3',
  treeChildLast:
    "before:content-[''] before:pointer-events-none before:absolute before:left-[-10px] before:top-[-4px] before:w-[9px] before:h-[20px] before:border-l-[1.5px] before:border-b-[1.5px] before:border-tree-guide before:rounded-bl-[5px]",
  treeChildMid:
    "before:content-[''] before:pointer-events-none before:absolute before:left-[-10px] before:top-[-4px] before:bottom-[-4px] before:w-[1.5px] before:bg-tree-guide after:content-[''] after:pointer-events-none after:absolute after:left-[-9px] after:top-[15px] after:w-[8px] after:h-[1.5px] after:bg-tree-guide",
  treeRow: 'vela-branch-tree-row flex items-start gap-1 min-w-0',
  treeNode:
    'vela-branch-tree-node grid text-start border-0 bg-transparent text-inherit cursor-default rounded-[var(--vela-radius-md)] py-1.5 px-2.5 hover:bg-menu-hover disabled:opacity-[0.55] disabled:cursor-default [&_small]:text-[10.5px] [&_small]:font-semibold [&_small]:text-subtle aria-[current=step]:bg-nav-selected aria-[current=step]:text-on-nav-selected aria-[current=step]:[&_small]:text-on-nav-selected-hint',
  treeText:
    'line-clamp-2 text-[length:var(--vela-text-xs)] leading-[1.45] wrap-break-word',
  bookmarkTrigger:
    'vela-branch-bookmark-trigger grid flex-none place-items-center size-6 mt-[2px] p-0 border-0 rounded-control bg-transparent text-muted [transition:opacity_var(--vela-duration-micro)_var(--vela-ease-standard),background-color_var(--vela-duration-micro)_var(--vela-ease-standard),color_var(--vela-duration-micro)_var(--vela-ease-standard)] [&:hover:not(:disabled)]:bg-fill-quiet [&:hover:not(:disabled)]:text-ink',
  bookmarkChip:
    'inline-flex items-center gap-1 justify-self-start max-w-full min-h-[22px] ms-2 py-[2px] px-2 border border-line rounded-[var(--vela-radius-pill)] bg-fill-quiet text-teal text-[11px] font-medium disabled:opacity-40 [&_span]:truncate [&:hover:not(:disabled)]:border-border-strong [&:hover:not(:disabled)]:text-ink',
} as const
