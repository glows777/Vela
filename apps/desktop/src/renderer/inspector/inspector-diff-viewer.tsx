import { ExternalLink } from 'lucide-react'
import { type ReactNode, type RefObject, useMemo } from 'react'
import type { WorkspaceDiffPatch } from '../../shared/workspace-inspector.ts'
import { inspectorStyles as styles } from './inspector-styles.ts'

type DiffLineKind = 'add' | 'del' | 'hunk' | 'meta' | 'ctx'

interface ParsedDiffRow {
  key: string
  kind: DiffLineKind
  oldLine: number | null
  newLine: number | null
  text: string
}

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/

function isMetaLine(line: string): boolean {
  return (
    line.startsWith('diff ') ||
    line.startsWith('index ') ||
    line.startsWith('--- ') ||
    line.startsWith('+++ ') ||
    line.startsWith('new file mode') ||
    line.startsWith('deleted file mode') ||
    line.startsWith('old mode') ||
    line.startsWith('new mode') ||
    line.startsWith('rename from ') ||
    line.startsWith('rename to ') ||
    line.startsWith('similarity index ') ||
    line.startsWith('Binary files ') ||
    line.startsWith('\\ ')
  )
}

function parseUnifiedDiff(text: string): ParsedDiffRow[] {
  if (!text) return []
  const lines = text.split('\n')
  if (lines.length > 0 && lines.at(-1) === '') lines.pop()
  const rows: ParsedDiffRow[] = []
  const seen = new Map<string, number>()
  let oldCursor: number | null = null
  let newCursor: number | null = null
  let inHunk = false

  for (const line of lines) {
    let kind: DiffLineKind = 'ctx'
    let oldLine: number | null = null
    let newLine: number | null = null

    const hunk = HUNK_HEADER_RE.exec(line)
    if (hunk) {
      kind = 'hunk'
      inHunk = true
      oldCursor = Number(hunk[1])
      newCursor = Number(hunk[2])
    } else if (line.startsWith('diff --git ')) {
      kind = 'meta'
      inHunk = false
      oldCursor = null
      newCursor = null
    } else if (!inHunk) {
      kind = isMetaLine(line) ? 'meta' : 'ctx'
    } else if (line.startsWith('\\ ')) {
      kind = 'meta'
    } else if (line.startsWith('+')) {
      kind = 'add'
      if (newCursor !== null) {
        newLine = newCursor
        newCursor += 1
      }
    } else if (line.startsWith('-')) {
      kind = 'del'
      if (oldCursor !== null) {
        oldLine = oldCursor
        oldCursor += 1
      }
    } else {
      kind = 'ctx'
      if (oldCursor !== null) {
        oldLine = oldCursor
        oldCursor += 1
      }
      if (newCursor !== null) {
        newLine = newCursor
        newCursor += 1
      }
    }

    const baseKey = `${kind}:${oldLine ?? ''}:${newLine ?? ''}:${line}`
    const count = (seen.get(baseKey) ?? 0) + 1
    seen.set(baseKey, count)
    rows.push({
      key: `${baseKey}#${count}`,
      kind,
      oldLine,
      newLine,
      text: line,
    })
  }
  return rows
}

function rowClassName(kind: DiffLineKind): string {
  switch (kind) {
    case 'add':
      return styles.diffLineAdd
    case 'del':
      return styles.diffLineDel
    case 'hunk':
      return styles.diffLineHunk
    case 'meta':
      return styles.diffLineMeta
    default:
      return styles.diffLineCtx
  }
}

export interface InspectorDiffViewerProps {
  patch?: WorkspaceDiffPatch | null
  binary?: boolean
  loading?: boolean
  error?: string
  emptyLabel?: string
  header?: ReactNode
  ariaLabel?: string
  scrollRef?: RefObject<HTMLDivElement | null>
  onScroll?: () => void
}

export function InspectorDetailHeader({
  path,
  onOpenFile,
  actions,
}: {
  path: string
  onOpenFile?: (relPath: string) => void
  actions?: ReactNode
}) {
  return (
    <div className={styles.detailHeader}>
      <span className={styles.detailPath} title={path}>
        {path}
      </span>
      {onOpenFile || actions ? (
        <div className={styles.detailActions}>
          {onOpenFile ? (
            <button
              type="button"
              className={styles.chipBtn}
              onClick={() => onOpenFile(path)}
            >
              <ExternalLink size={11} aria-hidden="true" />
              <span>Open file</span>
            </button>
          ) : null}
          {actions}
        </div>
      ) : null}
    </div>
  )
}

/** Shared unified diff viewer with old/new line numbers, truncation, binary, loading, and error states. */
export function InspectorDiffViewer({
  patch,
  binary = false,
  loading = false,
  error,
  emptyLabel = 'No diff to display.',
  header,
  ariaLabel = 'File diff',
  scrollRef,
  onScroll,
}: InspectorDiffViewerProps) {
  const rows = useMemo(
    () => (patch && !patch.binary ? parseUnifiedDiff(patch.text) : []),
    [patch],
  )
  const isBinary = binary || Boolean(patch?.binary)

  return (
    <section className={styles.detailPane} aria-label={ariaLabel}>
      {header}
      {isBinary ? (
        <div className={styles.emptyState}>
          Binary file — diff preview unavailable.
        </div>
      ) : error ? (
        <div className={styles.alert} role="alert">
          <span>{error}</span>
        </div>
      ) : loading ? (
        <div className={styles.emptyState} role="status">
          Loading diff…
        </div>
      ) : !patch || rows.length === 0 ? (
        <div className={styles.emptyState}>{emptyLabel}</div>
      ) : (
        <>
          {patch.truncated ? (
            <div className={styles.statusBanner} role="status">
              Showing a truncated diff.
            </div>
          ) : null}
          <div
            ref={scrollRef}
            onScroll={onScroll}
            className={styles.codeScroll}
          >
            <table className={styles.codeTable} aria-label="Unified diff">
              <tbody>
                {rows.map((row) => (
                  <tr
                    key={row.key}
                    className={rowClassName(row.kind)}
                    data-diff-kind={row.kind}
                  >
                    <td className={styles.gutter} aria-hidden="true">
                      {row.oldLine ?? ''}
                    </td>
                    <td className={styles.gutter} aria-hidden="true">
                      {row.newLine ?? ''}
                    </td>
                    <td className={styles.codeCell}>{row.text || ' '}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </section>
  )
}
