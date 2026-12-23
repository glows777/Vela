export const styles = {
  trigger:
    'grid flex-none place-items-center size-[30px] p-0 border-0 rounded-[8px] bg-transparent text-muted cursor-default transition-[background-color] duration-[120ms] ease-standard hover:bg-sidebar-hover hover:text-ink aria-expanded:bg-nav-selected aria-expanded:text-on-nav-selected aria-expanded:dark:shadow-[inset_0_0_0_0.5px_var(--vela-nav-selected-edge)]',
  orb: 'block size-[16px] rounded-[var(--vela-radius-round)] shadow-[inset_0_0_0_1px_var(--vela-border-strong)] [background:linear-gradient(135deg,var(--vela-sidebar)_0_48%,var(--vela-button)_52%_100%)]',
  panel:
    'vela-scenic-host fixed z-[45] w-[264px] p-[12px] rounded-[15px] border-0 bg-popover text-ink shadow-popover backdrop-blur-[24px] backdrop-saturate-[1.5] origin-bottom-left outline-none',
  content: 'relative z-[1] flex flex-col gap-[8px]',
  actions: 'flex flex-col gap-[2px]',
  actionRow:
    'group/quick-action flex items-center justify-between gap-[8px] w-full h-[36px] px-[8px] border-0 rounded-[9px] bg-transparent text-ink text-[length:var(--vela-text-sm)] font-medium text-left cursor-default transition-[background-color,color] duration-[120ms] ease-standard hover:bg-sidebar-hover active:bg-sidebar-selected focus-visible:outline-[2.5px] focus-visible:outline-solid focus-visible:outline-focus-ring focus-visible:outline-offset-[-1px]',
  actionMain: 'flex items-center gap-[8px] min-w-0 flex-1',
  actionIcon:
    'vela-scenic-label inline-flex flex-none text-muted transition-[color] duration-[120ms] ease-standard group-hover/quick-action:text-ink',
  actionLabel: 'vela-scenic-label min-w-0 truncate',
  actionShortcut:
    'vela-scenic-label flex-none text-subtle text-[11.5px] font-normal tabular-nums tracking-[0.02em]',
  divider: 'h-px bg-hairline',
  toolbar: 'flex items-center justify-between gap-[6px] min-h-[32px]',
  modeTrack:
    'inline-flex flex-none items-center gap-[2px] h-[32px] p-[2.5px] rounded-[9px] border-[0.5px] border-hairline bg-[color-mix(in_oklab,var(--vela-surface-subtle)_84%,transparent)] backdrop-blur-[10px] hc:border hc:border-line hc:bg-surface-subtle',
  modeBtn:
    'relative grid place-items-center w-[30px] h-[26px] p-0 border-0 rounded-[6.5px] bg-transparent cursor-default transition-[color] duration-[110ms] ease-vela-out has-[>input:focus-visible]:outline-[2.5px] has-[>input:focus-visible]:outline-solid has-[>input:focus-visible]:outline-focus-ring has-[>input:focus-visible]:outline-offset-0',
  modeInput:
    'appearance-none absolute inset-0 z-[2] m-0 size-full cursor-default opacity-0',
  modeBtnActive: 'text-ink',
  modeBtnIdle: 'text-muted hover:text-ink',
  modePill: 'bg-paper shadow-tab dark:bg-surface-active',
  modeIcon: 'relative z-[1] flex-none pointer-events-none',
  error: 'm-0 px-[2px] text-[11px] leading-[1.35] text-accent-ink break-words',
} as const
