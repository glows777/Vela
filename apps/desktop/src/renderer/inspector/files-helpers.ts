import type {
  WorkspaceFileEntry,
  WorkspaceFileStatusCode,
} from '../../shared/workspace-inspector.ts'

export {
  type HighlightedLine,
  type HighlightedSpan,
  languageFromPath,
} from '../components/code-highlight.ts'

export function formatByteSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${bytes} B`
}

export function ancestorDirs(relPath: string): string[] {
  const parts = relPath.split('/').filter(Boolean)
  const dirs: string[] = []
  for (let i = 0; i < parts.length - 1; i += 1) {
    dirs.push(parts.slice(0, i + 1).join('/'))
  }
  return dirs
}

export function sortEntries(
  entries: WorkspaceFileEntry[],
): WorkspaceFileEntry[] {
  return [...entries].sort((a, b) =>
    a.kind !== b.kind
      ? a.kind === 'dir'
        ? -1
        : 1
      : a.name.localeCompare(b.name),
  )
}

export function dirHasDirtyDescendant(
  dirPath: string,
  gitStatusMap?: ReadonlyMap<string, WorkspaceFileStatusCode>,
): boolean {
  if (!gitStatusMap || gitStatusMap.size === 0) return false
  const prefix = `${dirPath}/`
  for (const key of gitStatusMap.keys()) {
    if (key.startsWith(prefix)) return true
  }
  return false
}
