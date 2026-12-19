import type {
  WorkspaceFileEntry,
  WorkspaceFileStatusCode,
} from '../../shared/workspace-inspector.ts'
import type {
  SyntaxToken,
  SyntaxTokenKind,
} from '../components/code-highlight.ts'
import { splitRelPath } from './inspector-styles.ts'

interface HighlightedSpan {
  key: string
  kind: SyntaxTokenKind
  text: string
}

export interface HighlightedLine {
  lineNumber: number
  spans: HighlightedSpan[]
}

export function languageFromPath(relPath: string): string {
  const { name } = splitRelPath(relPath)
  const lower = name.toLowerCase()
  if (lower === 'dockerfile') return 'sh'
  const dot = lower.lastIndexOf('.')
  return dot === -1 ? 'text' : lower.slice(dot + 1)
}

export function splitTokensIntoLines(tokens: SyntaxToken[]): HighlightedLine[] {
  const lines: HighlightedLine[] = [{ lineNumber: 1, spans: [] }]
  for (const token of tokens) {
    const parts = token.text.split('\n')
    let offset = token.offset
    for (let i = 0; i < parts.length; i += 1) {
      if (i > 0) {
        lines.push({ lineNumber: lines.length + 1, spans: [] })
        offset += 1
      }
      const part = parts[i]!
      if (part.length > 0) {
        const current = lines.at(-1)!
        current.spans.push({
          key: `${current.lineNumber}:${offset}`,
          kind: token.kind,
          text: part,
        })
        offset += part.length
      }
    }
  }
  return lines
}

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
