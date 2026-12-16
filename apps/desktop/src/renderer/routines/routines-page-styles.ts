export const styles = {
  page: 'w-full overflow-y-auto pt-[clamp(24px,8vh,80px)] px-[28px] pb-[48px]',
  column: 'flex flex-col gap-[28px] w-full max-w-[580px] mx-auto',
  note: 'm-0 px-[2px] text-subtle text-[length:var(--vela-text-sm)]',
  error: 'm-0 text-accent-ink text-[length:var(--vela-text-sm)]',
  group: 'flex flex-col gap-[8px]',
  groupHead:
    'flex items-baseline gap-[6px] m-0 pl-[2px] text-muted text-[length:var(--vela-text-xs)] font-semibold',
  tag: 'font-normal',
  zone: 'font-normal ml-auto text-subtle',
  list: 'flex flex-col m-0 p-0 overflow-hidden list-none rounded-paper bg-paper shadow-[0_0_0_0.5px_var(--vela-hairline)]',
  row: 'vela-routines-row group/row relative flex items-center gap-[12px] min-h-[56px] py-[9px] pr-[8px] pl-[14px]',
  clock:
    'grid flex-none place-items-center w-[26px] h-[26px] rounded-[var(--vela-radius-round)] bg-nav-selected text-on-nav-selected',
  what: 'flex flex-auto flex-col gap-[2px] min-w-0',
  message:
    'm-0 overflow-hidden text-ink text-[length:var(--vela-text-sm)] font-semibold text-ellipsis whitespace-nowrap',
  meta: 'm-0 overflow-hidden text-muted text-[length:var(--vela-text-xs)] tabular-nums text-ellipsis whitespace-nowrap',
  rowActions:
    'flex flex-none gap-[2px] opacity-[0.55] transition-opacity duration-[120ms] ease-standard group-hover/row:opacity-100 focus-within:opacity-100',
} as const
