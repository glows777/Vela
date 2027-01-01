export type View =
  | { name: 'home' }
  | { name: 'usage' }
  | { name: 'routines' }
  | { name: 'memory' }
  | { name: 'settings' }
  | { name: 'project'; slug: string }
  | { name: 'agent'; address: string }
  | { name: 'archived-agent'; archiveId: string }
  | { name: 'remote-screen'; hostId: string }

export type HistoryEntry = {
  view: View
}

export type ViewHistory = {
  entries: HistoryEntry[]
  index: number
}

export const MAX_VIEW_HISTORY = 50

export function sameView(a: View, b: View): boolean {
  if (a.name !== b.name) return false
  if (a.name === 'project' && b.name === 'project') {
    return a.slug === b.slug
  }
  if (a.name === 'agent' && b.name === 'agent') {
    return a.address === b.address
  }
  if (a.name === 'archived-agent' && b.name === 'archived-agent') {
    return a.archiveId === b.archiveId
  }
  if (a.name === 'remote-screen' && b.name === 'remote-screen') {
    return a.hostId === b.hostId
  }
  return true
}

function sameHistoryEntry(a: HistoryEntry, b: HistoryEntry): boolean {
  return sameView(a.view, b.view)
}

export function createViewHistory(initial: HistoryEntry): ViewHistory {
  return { entries: [initial], index: 0 }
}

export function pushViewHistory(
  history: ViewHistory,
  entry: HistoryEntry,
): ViewHistory {
  const current = history.entries[history.index]
  if (current && sameHistoryEntry(current, entry)) return history
  const prefix = history.entries.slice(0, history.index + 1)
  prefix.push(entry)
  if (prefix.length > MAX_VIEW_HISTORY) {
    const trimmed = prefix.slice(prefix.length - MAX_VIEW_HISTORY)
    return { entries: trimmed, index: trimmed.length - 1 }
  }
  return { entries: prefix, index: prefix.length - 1 }
}

export function replaceViewHistory(
  history: ViewHistory,
  entry: HistoryEntry,
): ViewHistory {
  const current = history.entries[history.index]
  if (current && sameHistoryEntry(current, entry)) return history
  const next = history.entries.slice()
  next[history.index] = entry
  return { entries: next, index: history.index }
}

export function stepViewHistory(
  history: ViewHistory,
  delta: -1 | 1,
  isValid: (entry: HistoryEntry) => boolean = () => true,
): { history: ViewHistory; entry: HistoryEntry } | undefined {
  let cursor = history.index + delta
  while (cursor >= 0 && cursor < history.entries.length) {
    const candidate = history.entries[cursor]
    if (candidate && isValid(candidate)) {
      return {
        history: { entries: history.entries, index: cursor },
        entry: candidate,
      }
    }
    cursor += delta
  }
  return undefined
}
