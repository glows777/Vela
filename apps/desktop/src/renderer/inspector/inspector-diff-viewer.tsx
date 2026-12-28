import { ExternalLink, Quote, X } from 'lucide-react'
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import type { WorkspaceDiffPatch } from '../../shared/workspace-inspector.ts'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import {
  type DiffLineKind,
  type DiffQuotePayload,
  extractSelectedDiffRowIndices,
  formatDiffQuote,
  isQuotableDiffRow,
  type ParsedDiffRow,
  parseUnifiedDiff,
  selectQuotableRange,
  splitDiffRowText,
  stripTrailingCr,
} from './diff-quote.ts'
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

type DiffSelectionState = {
  mode: 'gutter' | 'native'
  anchor: number | null
  indices: number[]
}

const EMPTY_SELECTION: DiffSelectionState = {
  mode: 'gutter',
  anchor: null,
  indices: [],
}

function sameNumberArray(a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function clearNativeTableSelection(tableEl: HTMLTableElement | null): void {
  if (typeof window === 'undefined' || !tableEl) return
  const winSel = window.getSelection()
  if (
    winSel &&
    !winSel.isCollapsed &&
    winSel.anchorNode &&
    tableEl.contains(winSel.anchorNode)
  ) {
    winSel.removeAllRanges()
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
  onQuoteDiff?: (quote: DiffQuotePayload) => void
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

/** Shared unified diff viewer with old/new line numbers, line-quote selection, truncation, binary, loading, and error states. */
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
  onQuoteDiff,
}: InspectorDiffViewerProps) {
  const { t } = useI18n()
  const patchText = typeof patch?.text === 'string' ? patch.text : ''
  const rows = useMemo(
    () =>
      patch && !patch.binary && patchText ? parseUnifiedDiff(patchText) : [],
    [patch, patchText],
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

  const canQuote = Boolean(onQuoteDiff && !isBinary && patch && rows.length > 0)
  const tableRef = useRef<HTMLTableElement | null>(null)
  const [selection, setSelection] =
    useState<DiffSelectionState>(EMPTY_SELECTION)
  const patchKey = patch
    ? `${patch.path ?? ''}\0${patchText.length}\0${patchText.slice(0, 64)}`
    : ''
  const lastPatchKeyRef = useRef(patchKey)
  if (lastPatchKeyRef.current !== patchKey) {
    lastPatchKeyRef.current = patchKey
    if (selection.indices.length > 0 || selection.anchor !== null) {
      setSelection(EMPTY_SELECTION)
    }
  }

  const syncNativeSelection = useCallback(() => {
    if (!canQuote || typeof window === 'undefined') return
    const winSel = window.getSelection()
    const indices = extractSelectedDiffRowIndices(winSel, tableRef.current)
    setSelection((prev) => {
      if (indices.length > 0) {
        if (prev.mode === 'native' && sameNumberArray(prev.indices, indices)) {
          return prev
        }
        return { mode: 'native', anchor: indices[0]!, indices }
      }
      if (prev.mode === 'native' && prev.indices.length > 0) {
        return EMPTY_SELECTION
      }
      return prev
    })
  }, [canQuote])

  useEffect(() => {
    if (!canQuote || typeof document === 'undefined') return
    const onSelectionChange = () => syncNativeSelection()
    const tableEl = tableRef.current
    document.addEventListener('selectionchange', onSelectionChange)
    tableEl?.addEventListener('mouseup', onSelectionChange)
    return () => {
      document.removeEventListener('selectionchange', onSelectionChange)
      tableEl?.removeEventListener('mouseup', onSelectionChange)
    }
  }, [canQuote, syncNativeSelection])

  const clearSelection = useCallback(() => {
    setSelection(EMPTY_SELECTION)
    clearNativeTableSelection(tableRef.current)
  }, [])

  const handleGutterClick = useCallback(
    (rowIndex: number, shiftKey: boolean) => {
      if (!canQuote) return
      const row = rows[rowIndex]
      if (!row || !isQuotableDiffRow(row)) return
      clearNativeTableSelection(tableRef.current)
      setSelection((prev) => {
        if (shiftKey && prev.anchor !== null) {
          return {
            mode: 'gutter',
            anchor: prev.anchor,
            indices: selectQuotableRange(rows, prev.anchor, rowIndex),
          }
        }
        if (
          prev.mode === 'gutter' &&
          prev.indices.length === 1 &&
          prev.indices[0] === rowIndex
        ) {
          return EMPTY_SELECTION
        }
        return {
          mode: 'gutter',
          anchor: rowIndex,
          indices: [rowIndex],
        }
      })
    },
    [canQuote, rows],
  )

  const selectedSet = useMemo(
    () => new Set(selection.indices),
    [selection.indices],
  )

  const activeQuote = useMemo(() => {
    if (!canQuote || !patch || selection.indices.length === 0) return null
    return formatDiffQuote({
      path: patch.path,
      rows,
      selectedIndices: selection.indices,
    })
  }, [canQuote, patch, rows, selection.indices])

  const handleQuote = useCallback(() => {
    if (!activeQuote || !onQuoteDiff) return
    onQuoteDiff(activeQuote)
    clearSelection()
  }, [activeQuote, onQuoteDiff, clearSelection])

  const handlePaneKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLElement>) => {
      if (event.key === 'Escape' && selection.indices.length > 0) {
        event.stopPropagation()
        clearSelection()
      }
    },
    [selection.indices.length, clearSelection],
  )

  const resolvedEmptyLabel = emptyLabel ?? t('inspector.diff.empty')
  const resolvedAriaLabel = ariaLabel ?? t('inspector.diff.ariaLabel')

  return (
    <section
      className={styles.detailPane}
      aria-label={resolvedAriaLabel}
      onKeyDown={handlePaneKeyDown}
    >
      {header}
      {activeQuote ? (
        <div
          className={styles.quoteBar}
          data-diff-quote-bar="true"
          data-diff-quote-mode={activeQuote.isDiff ? 'diff' : 'code'}
        >
          <span className={styles.quoteMeta}>
            <span className={styles.quoteRange}>{activeQuote.rangeLabel}</span>
            {activeQuote.isDiff ? (
              <span className={styles.quoteTag}>diff</span>
            ) : null}
            <span className="truncate">
              {t('inspector.diff.selectedLines', {
                count: activeQuote.lineCount,
              })}
            </span>
          </span>
          <span className="flex flex-none items-center gap-1">
            <button
              type="button"
              className={styles.quoteBtn}
              data-diff-quote-btn="true"
              onMouseDown={(event) => event.preventDefault()}
              onClick={handleQuote}
            >
              <Quote size={11} aria-hidden="true" />
              <span>{t('inspector.diff.quoteAction')}</span>
            </button>
            <button
              type="button"
              className={styles.rowActionBtn}
              aria-label={t('inspector.diff.clearSelection')}
              title={t('inspector.diff.clearSelection')}
              onMouseDown={(event) => event.preventDefault()}
              onClick={clearSelection}
            >
              <X size={11} aria-hidden="true" />
            </button>
          </span>
        </div>
      ) : null}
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
              ref={tableRef}
              className={styles.codeTable}
              aria-label={t('inspector.diff.unifiedAria')}
            >
              <tbody>
                {rows.map((row, rowIndex) => {
                  const highlighted = highlightedByRow?.get(rowIndex)
                  const quotable = canQuote && isQuotableDiffRow(row)
                  const selected = selectedSet.has(rowIndex)
                  const gutterClass = cn(
                    styles.gutter,
                    quotable && styles.gutterSelectable,
                  )
                  const gutterTitle = quotable
                    ? t('inspector.diff.selectLineHint')
                    : undefined
                  return (
                    <tr
                      key={row.key}
                      className={cn(
                        rowClassName(row.kind),
                        selected && styles.diffLineSelected,
                        selected &&
                          row.kind === 'ctx' &&
                          styles.diffLineSelectedCtx,
                      )}
                      data-diff-kind={row.kind}
                      data-diff-row-index={rowIndex}
                      data-diff-quotable={quotable ? 'true' : undefined}
                      data-diff-selected={selected ? 'true' : undefined}
                    >
                      <td
                        className={gutterClass}
                        aria-hidden="true"
                        title={gutterTitle}
                        data-diff-gutter={quotable ? 'old' : undefined}
                        onClick={
                          quotable
                            ? (event) =>
                                handleGutterClick(rowIndex, event.shiftKey)
                            : undefined
                        }
                      >
                        {row.oldLine ?? ''}
                      </td>
                      <td
                        className={gutterClass}
                        aria-hidden="true"
                        title={gutterTitle}
                        data-diff-gutter={quotable ? 'new' : undefined}
                        onClick={
                          quotable
                            ? (event) =>
                                handleGutterClick(rowIndex, event.shiftKey)
                            : undefined
                        }
                      >
                        {row.newLine ?? ''}
                      </td>
                      <td
                        className={styles.codeCell}
                        data-diff-code-cell="true"
                      >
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
