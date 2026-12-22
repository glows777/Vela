import { ExternalLink } from 'lucide-react'
import { type ReactNode, type RefObject, useMemo } from 'react'
import type { WorkspaceDiffPatch } from '../../shared/workspace-inspector.ts'
import { useI18n } from '../i18n.tsx'
import { type HighlightedSpan, languageFromPath } from './files-helpers.ts'
import { CodeLineSpans } from './files-parts.tsx'
import { inspectorStyles as styles } from './inspector-styles.ts'
import {
  highlightLinesBest,
  MAX_SHIKI_HIGHLIGHT_CHARS,
  resolveShikiLanguage,
  type ShikiLanguageId,
  useShikiLanguageReady,
} from './shiki-highlighter.ts'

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

function diffSignClassName(kind: 'add' | 'del' | 'ctx'): string {
  switch (kind) {
    case 'add':
      return 'font-semibold text-live-dot select-none'
    case 'del':
      return 'font-semibold text-accent-ink select-none'
    default:
      return 'text-subtle select-none'
  }
}

function splitDiffRowText(row: ParsedDiffRow): { sign: string; body: string } {
  const prefix = row.kind === 'add' ? '+' : row.kind === 'del' ? '-' : ' '
  if (row.text.startsWith(prefix)) {
    return { sign: prefix, body: row.text.slice(1) }
  }
  return { sign: '', body: row.text }
}

function stripTrailingCr(line: string): string {
  return line.endsWith('\r') ? line.slice(0, -1) : line
}

interface HighlightedDiffBody {
  sign: string
  spans: readonly HighlightedSpan[]
}

function highlightDiffRows(
  rows: readonly ParsedDiffRow[],
  rawLang: string,
  shikiLang: ShikiLanguageId | null,
): ReadonlyMap<number, HighlightedDiffBody> {
  const result = new Map<number, HighlightedDiffBody>()
  if (rows.length === 0) return result

  // Guard total code volume across the entire diff to avoid main-thread stalls.
  let totalCodeChars = 0
  for (const row of rows) {
    if (row.kind === 'ctx' || row.kind === 'add' || row.kind === 'del') {
      totalCodeChars += row.text.length
    }
  }
  if (totalCodeChars > MAX_SHIKI_HIGHLIGHT_CHARS) return result

  let i = 0
  while (i < rows.length) {
    const row = rows[i]!
    if (row.kind === 'meta' || row.kind === 'hunk') {
      i += 1
      continue
    }

    const oldIndices: number[] = []
    const oldBodies: string[] = []
    const newIndices: number[] = []
    const newBodies: string[] = []
    let hasDel = false

    while (i < rows.length) {
      const current = rows[i]!
      if (current.kind === 'meta' || current.kind === 'hunk') break
      const { sign, body } = splitDiffRowText(current)
      const cleanBody = stripTrailingCr(body)
      result.set(i, { sign, spans: [] })

      if (current.kind === 'del') {
        hasDel = true
        oldIndices.push(i)
        oldBodies.push(cleanBody)
      } else if (current.kind === 'add') {
        newIndices.push(i)
        newBodies.push(cleanBody)
      } else {
        oldIndices.push(i)
        oldBodies.push(cleanBody)
        newIndices.push(i)
        newBodies.push(cleanBody)
      }
      i += 1
    }

    if (hasDel && oldBodies.length > 0) {
      const oldLines = highlightLinesBest(
        oldBodies.join('\n'),
        rawLang,
        shikiLang,
        { cache: false },
      )
      for (let k = 0; k < oldIndices.length; k += 1) {
        const idx = oldIndices[k]!
        if (rows[idx]!.kind === 'del') {
          const entry = result.get(idx)!
          entry.spans = oldLines[k]?.spans ?? []
        }
      }
    }

    if (newBodies.length > 0) {
      const newLines = highlightLinesBest(
        newBodies.join('\n'),
        rawLang,
        shikiLang,
        { cache: false },
      )
      for (let k = 0; k < newIndices.length; k += 1) {
        const idx = newIndices[k]!
        const entry = result.get(idx)!
        entry.spans = newLines[k]?.spans ?? []
      }
    }
  }

  return result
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
  const { t } = useI18n()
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
              <span>{t('inspector.diff.openFile')}</span>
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
  emptyLabel,
  header,
  ariaLabel,
  scrollRef,
  onScroll,
}: InspectorDiffViewerProps) {
  const { t } = useI18n()
  const rows = useMemo(
    () => (patch && !patch.binary ? parseUnifiedDiff(patch.text) : []),
    [patch],
  )
  const isBinary = binary || Boolean(patch?.binary)
  const rawLang = patch?.path ? languageFromPath(patch.path) : 'text'
  const shikiLang = resolveShikiLanguage(rawLang)
  const canHighlight = useMemo(() => {
    if (isBinary) return false
    let chars = 0
    let hasCode = false
    for (const row of rows) {
      if (row.kind === 'ctx' || row.kind === 'add' || row.kind === 'del') {
        hasCode = true
        chars += row.text.length
        if (chars > MAX_SHIKI_HIGHLIGHT_CHARS) return false
      }
    }
    return hasCode
  }, [isBinary, rows])
  const readyTick = useShikiLanguageReady(shikiLang, canHighlight)
  const highlightedByRow = useMemo(() => {
    void readyTick
    if (!canHighlight) return null
    return highlightDiffRows(rows, rawLang, shikiLang)
  }, [rows, rawLang, shikiLang, canHighlight, readyTick])
  const resolvedEmptyLabel = emptyLabel ?? t('inspector.diff.empty')
  const resolvedAriaLabel = ariaLabel ?? t('inspector.diff.ariaLabel')

  return (
    <section className={styles.detailPane} aria-label={resolvedAriaLabel}>
      {header}
      {isBinary ? (
        <div className={styles.emptyState}>
          {t('inspector.diff.binaryUnavailable')}
        </div>
      ) : error ? (
        <div className={styles.alert} role="alert">
          <span>{error}</span>
        </div>
      ) : loading ? (
        <div className={styles.emptyState} role="status">
          {t('inspector.diff.loading')}
        </div>
      ) : !patch || rows.length === 0 ? (
        <div className={styles.emptyState}>{resolvedEmptyLabel}</div>
      ) : (
        <>
          {patch.truncated ? (
            <div className={styles.statusBanner} role="status">
              {t('inspector.diff.truncated')}
            </div>
          ) : null}
          <div
            ref={scrollRef}
            onScroll={onScroll}
            className={styles.codeScroll}
          >
            <table
              className={styles.codeTable}
              aria-label={t('inspector.diff.unifiedAria')}
            >
              <tbody>
                {rows.map((row, rowIndex) => {
                  const highlighted = highlightedByRow?.get(rowIndex)
                  return (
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
                      <td className={styles.codeCell}>
                        {highlighted &&
                        (row.kind === 'add' ||
                          row.kind === 'del' ||
                          row.kind === 'ctx') ? (
                          <>
                            {highlighted.sign ? (
                              <span className={diffSignClassName(row.kind)}>
                                {highlighted.sign}
                              </span>
                            ) : null}
                            <span
                              className={
                                row.kind === 'ctx' ? undefined : 'text-ink'
                              }
                            >
                              <CodeLineSpans
                                spans={highlighted.spans}
                                emptyFallback={highlighted.sign ? '' : ' '}
                              />
                            </span>
                          </>
                        ) : (
                          row.text || ' '
                        )}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        </>
      )}
    </section>
  )
}
