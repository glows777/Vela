import type {
  MemoryLintReport,
  MemoryNote,
  MemoryNoteType,
} from '../../shared/bridge.ts'

export type MemoryProjectTarget = {
  id: string
  name: string
}

export type MemoryCategoryFilter = 'all' | MemoryNoteType
export type MemoryScopeFilter = 'all' | 'global' | string

export function memoryNoteKey(
  note: Pick<MemoryNote, 'projectId' | 'filename'>,
): string {
  return `${note.projectId ?? 'global'}:${note.filename}`
}

export function formatMemoryScopeLabel(
  projectId: string | null,
  projects: readonly MemoryProjectTarget[],
  globalLabel = 'Account',
): string {
  if (!projectId) return globalLabel
  const found = projects.find((project) => project.id === projectId)
  return found ? found.name : projectId
}

export function filterMemoryNotes(
  notes: readonly MemoryNote[],
  options: {
    scope: MemoryScopeFilter
    category: MemoryCategoryFilter
    query: string
  },
): MemoryNote[] {
  const query = options.query.trim().toLowerCase()
  return notes
    .filter((note) => {
      if (options.scope === 'global' && note.projectId !== null) return false
      if (
        options.scope !== 'all' &&
        options.scope !== 'global' &&
        note.projectId !== options.scope
      ) {
        return false
      }
      if (options.category !== 'all' && note.type !== options.category) {
        return false
      }
      if (!query) return true
      const haystack = [
        note.name,
        note.description,
        note.content,
        note.filename,
      ]
        .join('\n')
        .toLowerCase()
      return haystack.includes(query)
    })
    .slice()
    .sort((a, b) => {
      const timeDiff = (b.lastWriteAt ?? 0) - (a.lastWriteAt ?? 0)
      if (timeDiff !== 0) return timeDiff
      return a.name.localeCompare(b.name)
    })
}

export function flattenMemoryLintIssues(
  reports: readonly MemoryLintReport[],
): Array<{ key: string; name: string; message: string }> {
  const out: Array<{ key: string; name: string; message: string }> = []
  for (const report of reports) {
    for (const issue of report.issues) {
      out.push({
        key: `${memoryNoteKey(report.entry)}:${issue.kind}:${issue.message}`,
        name: report.entry.name,
        message: issue.message,
      })
    }
  }
  return out
}

export function collectSettledMemoryScopes<T>(
  entries: ReadonlyArray<{
    scopeLabel: string
    result: PromiseSettledResult<T[]>
  }>,
  formatError: (cause: unknown) => string,
): { items: T[]; errors: string[] } {
  const items: T[] = []
  const errors: string[] = []
  for (const entry of entries) {
    if (entry.result.status === 'fulfilled') {
      items.push(...entry.result.value)
    } else {
      errors.push(`${entry.scopeLabel}: ${formatError(entry.result.reason)}`)
    }
  }
  return { items, errors }
}

export function shouldSyncMemoryDraft(
  selectedNote: MemoryNote | undefined,
  _currentDraftKey: string | undefined,
  creatingNew: boolean,
  isDirty: boolean,
): boolean {
  if (creatingNew || isDirty) return false
  if (!selectedNote) return true
  return true
}
