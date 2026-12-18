export const styles = {
  wrap: 'vela-session-wrap relative flex flex-1 flex-col min-w-0 min-h-0',
  compact: 'vela-session-compact',
  topbar:
    'vela-session-topbar flex flex-none items-center justify-between w-full',
  left: 'vela-session-left flex items-center min-w-0',
  back: 'inline-flex items-center gap-1 py-1 pr-2 pl-1 border-0 rounded-[var(--vela-radius-md)] bg-transparent text-teal text-[length:var(--vela-text-xs)] font-semibold hover:bg-menu-hover',
  title:
    'm-0 text-ink text-[length:var(--vela-text-md)] font-bold tracking-[-0.015em] truncate',
  state:
    'vela-session-state inline-flex items-center gap-[6px] flex-none h-[26px] m-0 py-0 px-[10px] rounded-[var(--vela-radius-pill)] text-[length:var(--vela-text-xs)] font-semibold [&[data-state=running]_[data-thinking-mark]]:text-mint [&[data-state=queued]_svg]:text-mint [&[data-state=done]_svg]:text-on-nav-selected',
  progress: 'font-mono text-[length:var(--vela-text-xs)] truncate',
  right: 'vela-session-right flex items-center flex-none',
  renameForm: 'flex items-center gap-[6px]',
  renameInput:
    'min-w-[180px] h-[var(--vela-control-sm)] py-0 px-[10px] border border-border-strong rounded-[var(--vela-radius-md)] bg-canvas text-ink text-[length:var(--vela-text-sm)]',
  subtle:
    'vela-session-subtle w-full m-0 text-muted text-[length:var(--vela-text-xs)] leading-[1.5]',
  composerDock:
    "vela-session-dock relative flex flex-none flex-col gap-[6px] w-full before:content-[''] before:absolute before:-top-6 before:right-0 before:left-0 before:h-6 before:bg-[linear-gradient(to_bottom,transparent,var(--vela-white))] before:pointer-events-none",
  threadBar: 'vela-session-thread-bar',
  iconBack:
    'grid flex-none place-items-center size-[26px] -ml-[6px] p-0 border-0 rounded-[var(--vela-radius-md)] bg-transparent text-muted hover:bg-fill-quiet hover:text-ink',
  threadTitle:
    'm-0 text-ink text-[length:var(--vela-text-base)] font-semibold tracking-[-0.015em] truncate',
  quietState:
    'inline-flex items-center gap-[6px] flex-none min-w-0 max-w-[180px] m-0 text-muted text-[length:var(--vela-text-xs)] data-[failed=true]:text-accent-ink',
  empty:
    'm-0 my-auto flex flex-col items-center gap-2.5 py-12 text-center text-muted text-[length:var(--vela-text-base)] leading-[var(--vela-leading-body)]',
  liveThinkingRow:
    'flex items-center gap-2 px-1 pb-0.5 text-muted text-[length:var(--vela-text-xs)]',
  notice: 'm-0 text-accent-ink text-[length:var(--vela-text-sm)]',
  errorCard:
    'flex flex-none flex-wrap items-start justify-between gap-y-[10px] gap-x-[14px] w-full py-[11px] px-[14px] border border-need-ring border-l-[3px] border-l-accent rounded-inner bg-need-soft',
  errorMain: 'flex flex-[1_1_260px] flex-col gap-[3px] min-w-0',
  errorHead: 'flex flex-wrap items-baseline gap-y-1 gap-x-2',
  errorLabel: 'm-0 text-muted text-[length:var(--vela-text-xs)] font-medium',
  errorTitle: 'm-0 text-accent-ink text-[12.5px] font-bold leading-[1.35]',
  errorMessage:
    'm-0 text-ink text-[length:var(--vela-text-sm)] leading-[1.5] whitespace-pre-wrap wrap-anywhere select-text',
  errorText: 'm-0 text-muted text-[length:var(--vela-text-xs)] leading-[1.45]',
  errorDetails: 'vela-session-error-details mt-1',
  raw: 'vela-session-raw py-3 px-[14px] overflow-x-auto border border-terminal-border rounded-inner bg-inverse text-on-inverse shadow-bash font-mono text-[length:var(--vela-text-xs)] whitespace-pre-wrap wrap-anywhere select-text',
  errorActions: 'inline-flex flex-none flex-wrap items-center gap-[6px]',
  errorActionQuiet: 'border-paper-edge bg-canvas text-ink',
  findBar:
    'vela-session-find-bar z-[6] flex items-center gap-1 max-w-[min(320px,calc(100%-32px))] py-1 pr-[6px] pl-[10px] border-0 rounded-inner bg-popover backdrop-blur-[28px] backdrop-saturate-[1.8] shadow-popover',
  findInput:
    'flex-[1_1_140px] min-w-[80px] h-6 p-0 border-0 bg-transparent text-ink text-[length:var(--vela-text-xs)] outline-none placeholder:text-subtle',
  findCount:
    'flex-none px-1 text-subtle text-[11px] tabular-nums whitespace-nowrap',
  findBtn:
    'grid flex-none place-items-center size-6 p-0 border-0 rounded-[var(--vela-radius-sm)] bg-transparent text-muted cursor-default [&:hover:not(:disabled)]:bg-fill-quiet [&:hover:not(:disabled)]:text-ink disabled:opacity-40',
} as const
