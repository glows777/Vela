export type CommandPaletteGroup =
  | 'Projects'
  | 'Agents'
  | 'Sessions'
  | 'PastArchived'
  | 'Commands'
  | 'AgentChats'
  | 'Messages'

export type CommandPaletteIconKind =
  | 'local'
  | 'lark'
  | 'agent'
  | 'archive'
  | 'session'
  | 'home'
  | 'usage'
  | 'routines'
  | 'memory'
  | 'settings'
  | 'new'
  | 'panel'
  | 'theme'
  | 'pr'
  | 'worktree'
  | 'monitor'

type CommandPaletteInlineControl =
  | { kind: 'toggle'; checked: boolean; valueLabel?: string }
  | { kind: 'cycle'; valueLabel: string }

export interface CommandPaletteItem {
  id: string
  group: CommandPaletteGroup
  label: string
  detail?: string
  badge?: string
  snippet?: string
  highlightQuery?: string
  shortcut?: string
  iconKind: CommandPaletteIconKind
  agentEngine?: string
  tone?: 'waiting' | 'running' | 'idle'
  keywords?: string
  /** When true, activating the item applies live without closing Command Palette. */
  keepOpen?: boolean
  /** Optional inline live setting control rendered on the right of the palette row. */
  inlineControl?: CommandPaletteInlineControl
  /** Optional secondary action invoked via `Shift+Enter` or inline action button. */
  secondaryAction?: {
    label: string
    shortcutHint?: string
    onSelect: () => void
  }
  onSelect: () => void
}

const EMPTY_QUERY_SESSION_LIMIT = 12
const EMPTY_QUERY_PAST_ARCHIVED_LIMIT = 6
const MAX_RESULTS_PER_GROUP = 20

/** Returns true when pressing ⌘K / Ctrl+K should toggle the command palette open or closed (#696). */
export function shouldToggleCommandPalette(
  key: string,
  paletteOpen: boolean,
  hasOpenDialog: boolean,
): boolean {
  if (key.toLowerCase() !== 'k') return false
  return paletteOpen || !hasOpenDialog
}

/**
 * Filters command palette entries across label, detail, and keywords using whitespace-delimited
 * AND tokens, ranking label prefix matches ahead of substring matches.
 */
export function filterPaletteItems<
  T extends Omit<CommandPaletteItem, 'onSelect'>,
>(items: readonly T[], rawQuery: string): T[] {
  const query = rawQuery.trim().toLowerCase()
  if (!query) {
    let sessionsSeen = 0
    let pastArchivedSeen = 0
    return items.filter((item) => {
      if (item.group === 'Sessions') {
        sessionsSeen += 1
        return sessionsSeen <= EMPTY_QUERY_SESSION_LIMIT
      }
      if (item.group === 'PastArchived') {
        pastArchivedSeen += 1
        return pastArchivedSeen <= EMPTY_QUERY_PAST_ARCHIVED_LIMIT
      }
      return true
    })
  }

  const tokens = query.split(/\s+/).filter(Boolean)
  const scored: Array<{ item: T; rank: number; index: number }> = []

  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]!
    const labelLower = item.label.toLowerCase()
    const haystack = [item.label, item.detail ?? '', item.keywords ?? '']
      .join(' ')
      .toLowerCase()

    if (!tokens.every((token) => haystack.includes(token))) continue

    const rank = labelLower.startsWith(query)
      ? 0
      : labelLower.includes(query)
        ? 1
        : 2
    scored.push({ item, rank, index })
  }

  scored.sort((a, b) => a.rank - b.rank || a.index - b.index)

  const counts = new Map<CommandPaletteGroup, number>()
  const result: T[] = []
  for (const entry of scored) {
    const seen = counts.get(entry.item.group) ?? 0
    if (seen >= MAX_RESULTS_PER_GROUP) continue
    counts.set(entry.item.group, seen + 1)
    result.push(entry.item)
  }
  return result
}
