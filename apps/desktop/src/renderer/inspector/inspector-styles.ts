import type {
  WorkspaceFileStatusCode,
  WorkspaceInspectorTarget,
} from '../../shared/workspace-inspector.ts'
import type { SyntaxTokenKind } from '../components/code-highlight.ts'

export const inspectorStyles = {
  root: 'flex flex-1 flex-col min-h-0 overflow-hidden bg-paper text-ink text-[length:var(--vela-text-xs)]',
  toolbar:
    'flex flex-none items-center justify-between gap-2 px-3 py-2 border-b border-line bg-paper',
  toolbarGroup: 'flex min-w-0 items-center gap-2',
  iconBtn:
    'inline-flex flex-none items-center justify-center size-6 rounded-control border border-transparent bg-transparent text-muted cursor-default transition-[background-color,color] duration-micro ease-standard hover:bg-fill-quiet hover:text-ink active:bg-surface-active disabled:opacity-45',
  chipBtn:
    'inline-flex flex-none items-center gap-1 h-6 px-2 rounded-control border border-line bg-canvas text-muted text-[11px] font-medium cursor-default transition-[background-color,border-color,color] duration-micro ease-standard hover:border-border-strong hover:text-ink active:bg-surface-active aria-pressed:border-border-strong aria-pressed:bg-nav-selected aria-pressed:text-on-nav-selected disabled:opacity-45',
  splitStack: 'flex flex-1 min-h-0 flex-col overflow-hidden',
  splitWide: 'flex flex-1 min-h-0 flex-row overflow-hidden',
  listPaneStack:
    'flex flex-none flex-col max-h-[44%] min-h-0 overflow-hidden border-b border-line bg-canvas',
  listPaneWide:
    'flex flex-none flex-col w-[248px] min-h-0 overflow-hidden border-r border-line bg-canvas',
  detailPane: 'flex flex-1 min-w-0 min-h-0 flex-col overflow-hidden bg-paper',
  listScroll: 'flex-1 min-h-0 overflow-y-auto py-1',
  sectionHeader:
    'flex items-center justify-between gap-2 px-2.5 pt-2 pb-1 text-[11px] font-semibold text-muted select-none',
  sectionAction:
    'inline-flex items-center gap-1 px-1.5 py-0.5 rounded-control border-0 bg-transparent text-[11px] font-medium text-teal cursor-default hover:bg-fill-quiet hover:text-ink disabled:opacity-45',
  row: 'group relative flex items-center gap-1.5 mx-1.5 rounded-control text-ink transition-[background-color] duration-micro ease-standard hover:bg-sidebar-hover',
  rowActive: 'bg-nav-selected text-on-nav-selected hover:bg-nav-selected',
  rowBtn:
    'flex flex-1 min-w-0 items-center gap-1.5 py-1.5 px-2 border-0 bg-transparent text-left text-inherit cursor-default focus-visible:outline-[2px] focus-visible:outline-focus-ring focus-visible:outline-offset-[-2px] rounded-control',
  rowActions:
    'flex flex-none items-center gap-0.5 pr-1 opacity-0 transition-opacity duration-micro group-hover:opacity-100 group-focus-within:opacity-100',
  rowActionsVisible: 'opacity-100',
  rowActionBtn:
    'inline-flex items-center justify-center size-5 rounded-control border-0 bg-transparent text-muted cursor-default hover:bg-fill-quiet hover:text-ink disabled:opacity-45',
  rowActionDanger:
    'inline-flex items-center justify-center size-5 rounded-control border-0 bg-transparent text-muted cursor-default hover:bg-accent-soft hover:text-accent-ink disabled:opacity-45',
  statusBadge:
    'inline-flex flex-none items-center justify-center w-4 h-4 rounded-[4px] font-mono text-[10px] font-semibold leading-none',
  fileName: 'truncate font-medium text-[length:var(--vela-text-xs)]',
  fileDir: 'truncate text-[11px] text-subtle',
  stats: 'flex flex-none items-center gap-1 font-mono text-[11px] tabular-nums',
  statAdd: 'text-live',
  statDel: 'text-accent-ink',
  statBin: 'text-subtle',
  detailHeader:
    'flex flex-none items-center justify-between gap-2 px-3 py-1.5 border-b border-hairline bg-code-head',
  detailPath: 'min-w-0 truncate font-mono text-[11.5px] font-medium text-ink',
  detailActions: 'flex flex-none items-center gap-1',
  emptyState:
    'flex flex-1 items-center justify-center p-4 text-center text-muted text-[length:var(--vela-text-xs)]',
  statusBanner:
    'flex-none px-3 py-1.5 border-b border-hairline bg-fill-quiet text-muted text-[11px]',
  alert:
    'flex flex-none items-start justify-between gap-2 m-2 px-2.5 py-2 rounded-control border border-paper-edge bg-accent-soft text-accent-ink text-[length:var(--vela-text-xs)] leading-[1.4]',
  composer:
    'flex flex-none flex-col gap-2 p-2.5 border-t border-line bg-canvas',
  textarea:
    'w-full min-h-[54px] max-h-[120px] resize-y px-2.5 py-1.5 rounded-control border border-line bg-paper text-ink placeholder:text-subtle text-[length:var(--vela-text-xs)] leading-[1.45] focus:outline-none focus:border-border-strong',
  composerFoot: 'flex items-center justify-between gap-2',
  composerHint: 'truncate text-[11px] text-muted tabular-nums',
  pill: 'inline-flex items-center gap-1 px-1.5 py-0.5 rounded-[var(--vela-radius-pill)] bg-live-soft text-live font-mono text-[10.5px] font-semibold tabular-nums',
  localBadge:
    'inline-flex flex-none items-center font-mono text-[10px] font-semibold text-live-dot leading-none',
  searchBar:
    'flex flex-none items-center gap-1.5 px-2 py-1.5 border-b border-hairline bg-canvas',
  searchInputWrap:
    'relative flex flex-1 min-w-0 items-center rounded-control border border-line bg-paper focus-within:border-border-strong',
  searchInput:
    'w-full h-6 pl-6 pr-6 border-0 bg-transparent text-ink placeholder:text-subtle text-[length:var(--vela-text-xs)] focus:outline-none',
  codeScroll:
    'flex-1 min-h-0 overflow-auto bg-code font-mono text-[12px] leading-[1.55] select-text cursor-text',
  codeTable: 'w-full min-w-max border-collapse',
  gutter:
    'w-10 px-2 text-right text-subtle text-[11px] tabular-nums select-none align-top border-r border-hairline',
  gutterSelectable:
    'cursor-pointer transition-colors duration-micro hover:text-ink',
  codeCell: 'px-3 whitespace-pre align-top',
  diffLineAdd: 'bg-live-soft text-live',
  diffLineDel: 'bg-accent-soft text-accent-ink',
  diffLineHunk: 'bg-fill-quiet text-teal',
  diffLineMeta: 'text-subtle',
  diffLineCtx: 'text-ink',
  diffLineSelected:
    'shadow-[inset_2px_0_0_var(--vela-teal)] [&_td:first-child]:text-ink [&_td:nth-child(2)]:text-ink',
  diffLineSelectedCtx: 'bg-fill-quiet',
  quoteBar:
    'flex flex-none items-center justify-between gap-2 px-3 py-1 border-b border-hairline bg-canvas text-[11px] select-none',
  quoteMeta: 'flex min-w-0 items-center gap-1.5 text-muted',
  quoteRange: 'font-mono font-medium text-ink tabular-nums',
  quoteTag:
    'inline-flex items-center px-1.5 py-px rounded-[var(--vela-radius-pill)] bg-fill-quiet font-mono text-[10px] text-muted',
  quoteBtn:
    'inline-flex flex-none items-center gap-1 h-6 px-2 rounded-control border border-border-strong bg-paper text-ink text-[11px] font-medium cursor-default transition-[background-color,border-color,color] duration-micro ease-standard hover:bg-fill-quiet active:bg-surface-active',
} as const

export const SYNTAX_TOKEN_CLASS: Record<
  Exclude<SyntaxTokenKind, 'plain'>,
  string
> = {
  kw: 'text-syn-kw font-medium',
  fn: 'text-syn-fn',
  str: 'text-syn-str',
  num: 'text-syn-num',
  type: 'text-syn-type',
  cm: 'text-syn-cm italic',
  op: 'text-syn-op',
}

export function inspectorSplitClasses(wide: boolean) {
  return wide
    ? {
        container: inspectorStyles.splitWide,
        listPane: inspectorStyles.listPaneWide,
        layout: 'wide' as const,
      }
    : {
        container: inspectorStyles.splitStack,
        listPane: inspectorStyles.listPaneStack,
        layout: 'stacked' as const,
      }
}

export function inspectorStatusBadgeClass(
  code: WorkspaceFileStatusCode,
): string {
  switch (code) {
    case 'A':
    case '?':
      return `${inspectorStyles.statusBadge} bg-live-soft text-live`
    case 'D':
    case 'U':
      return `${inspectorStyles.statusBadge} bg-accent-soft text-accent-ink`
    default:
      return `${inspectorStyles.statusBadge} bg-fill-quiet text-teal`
  }
}

export function inspectorTargetKey(target: WorkspaceInspectorTarget): string {
  return target.kind === 'herdr'
    ? `herdr:${target.address}`
    : `session:${target.sessionId}`
}

export function splitRelPath(relPath: string): { name: string; dir: string } {
  const slash = relPath.lastIndexOf('/')
  if (slash === -1) return { name: relPath, dir: '' }
  return { name: relPath.slice(slash + 1), dir: relPath.slice(0, slash) }
}
