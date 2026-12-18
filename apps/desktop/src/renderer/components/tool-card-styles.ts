/** Tailwind class map for `tool-card.tsx`. */
const diffLine = 'flex gap-2 py-px px-2 whitespace-pre-wrap wrap-anywhere'

export const styles = {
  rowWrap:
    'flex flex-col rounded-[var(--vela-radius-md)] overflow-hidden transition-[background-color] duration-fast ease-standard has-[.vela-tool-chevron-open]:bg-group has-[.vela-tool-chevron-open]:shadow-[inset_0_0_0_0.5px_var(--vela-hairline)]',
  row: 'group/tool-row flex items-center gap-[7px] w-full min-h-[26px] py-[3px] px-1.5 border-0 bg-transparent text-ink font-sans text-[length:var(--vela-text-sm)] text-start rounded-[var(--vela-radius-md)] transition-[background-color] duration-micro ease-standard hover:bg-fill-quiet motion-reduce:[transition-property:opacity] motion-reduce:duration-quick',
  toolIcon: 'grid flex-none place-items-center size-3.5 text-subtle',
  liveDot:
    'size-1.5 rounded-[var(--vela-radius-round)] bg-live-dot shadow-[0_0_0_3px_var(--vela-live-soft)] animate-[vela-live-pulse_var(--vela-duration-pulse)_var(--vela-ease-in-out)_infinite] motion-reduce:animate-none',
  pendingDot: 'size-1.5 rounded-[var(--vela-radius-round)] bg-muted',
  srOnly: 'sr-only',
  okIcon: 'text-subtle',
  errIcon: 'text-accent-ink',
  name: 'flex-none font-mono text-[length:var(--vela-text-xs)] font-semibold text-ink',
  arg: 'flex-auto min-w-0 overflow-hidden text-subtle font-mono text-[length:var(--vela-text-xs)] text-ellipsis whitespace-nowrap',
  spacer: 'flex-auto',
  duration:
    'flex-none text-subtle font-mono text-[length:var(--vela-text-xs)] tabular-nums',
  chevron:
    'flex-none text-subtle opacity-0 [transition:transform_200ms_var(--vela-ease-standard),opacity_120ms_var(--vela-ease-standard)] group-hover/tool-row:opacity-100 group-focus-visible/tool-row:opacity-100 motion-reduce:[transition-property:opacity] motion-reduce:duration-quick',
  chevronOpen: 'vela-tool-chevron-open opacity-100 [transform:rotate(90deg)]',
  details:
    'flex flex-col gap-[var(--vela-space-2)] pt-[var(--vela-space-2)] px-[var(--vela-space-3)] pb-[var(--vela-space-3)] border-t-[0.5px] border-hairline',
  pre: 'm-0 p-[var(--vela-space-2)] rounded-[var(--vela-radius-sm)] bg-bubble text-ink font-mono text-[length:calc(var(--vela-chat-text-size)-2px)] leading-[1.5] max-h-56 overflow-auto whitespace-pre-wrap wrap-anywhere select-text',
  preError: 'text-accent-ink',
  diff: 'flex flex-col rounded-[var(--vela-radius-sm)] overflow-auto max-h-56 font-mono text-[length:calc(var(--vela-chat-text-size)-2px)] leading-[1.5]',
  diffAdd: `${diffLine} bg-selected text-on-selected`,
  diffRemove: `${diffLine} bg-diff-remove text-muted`,
  bashDrawerWrap: 'pt-1 pb-1.5',
  bashBox:
    'flex flex-col border border-terminal-border rounded-[9px] bg-inverse text-on-inverse shadow-bash overflow-hidden',
  bashHead:
    'flex items-center justify-between gap-2.5 py-1.5 px-2.5 border-b border-terminal-border bg-inverse-raised',
  bashTitle:
    'inline-flex items-center gap-[7px] min-w-0 text-terminal-tool font-mono text-[length:var(--vela-text-xs)] [&_code]:overflow-hidden [&_code]:text-ellipsis [&_code]:whitespace-nowrap',
  bashMeta:
    'inline-flex flex-none items-center gap-1.5 text-terminal-tool font-mono text-[length:var(--vela-text-xs)] tabular-nums',
  bashDot:
    'size-1.5 rounded-[var(--vela-radius-round)] bg-mint animate-[vela-live-pulse_var(--vela-duration-pulse)_var(--vela-ease-in-out)_infinite] motion-reduce:animate-none',
  bashOutput:
    'm-0 py-2 px-2.5 max-h-44 overflow-auto font-mono text-[length:calc(var(--vela-chat-text-size)-2px)] leading-[1.5] text-terminal-tool whitespace-pre-wrap wrap-anywhere select-text',
} as const
