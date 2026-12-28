/**
 * Unified diff row parser, structured line-quote formatter, and DOM selection
 * extractor for quoting Changes / Commits diff lines into the active Composer.
 *
 * Formatting contract:
 * - Only added/unchanged lines -> file path + new-file line range (`path:L10-L15`)
 *   followed by a syntax-tagged fenced code block.
 * - Selection including any removed line -> file path + line anchor followed by
 *   a `diff` fenced block preserving `+`/`-`/` ` prefixes and `@@` hunk headers.
 */

import { languageFromPath } from './files-helpers.ts'

export type DiffLineKind = 'add' | 'del' | 'hunk' | 'meta' | 'ctx'

export interface ParsedDiffRow {
  key: string
  index: number
  kind: DiffLineKind
  oldLine: number | null
  newLine: number | null
  /** Effective new-file line anchor (`newLine` for add/ctx; next new-file cursor for `del`). */
  newLineAnchor: number | null
  /** Nearest preceding hunk header (`@@ -a,b +c,d @@ ...`) in the same file section. */
  hunkHeader: string | null
  text: string
}

export interface DiffQuotePayload {
  path: string
  reference: string
  rangeLabel: string
  isDiff: boolean
  lineCount: number
  markdown: string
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

export function isQuotableDiffRow(row: ParsedDiffRow): boolean {
  return row.kind === 'add' || row.kind === 'del' || row.kind === 'ctx'
}

export function splitDiffRowText(row: ParsedDiffRow): {
  sign: string
  body: string
} {
  const prefix = row.kind === 'add' ? '+' : row.kind === 'del' ? '-' : ' '
  if (row.text.startsWith(prefix)) {
    return { sign: prefix, body: row.text.slice(1) }
  }
  return { sign: '', body: row.text }
}

export function stripTrailingCr(line: string): string {
  return line.endsWith('\r') ? line.slice(0, -1) : line
}

export function parseUnifiedDiff(text: string): ParsedDiffRow[] {
  if (!text) return []
  const lines = text.split('\n')
  if (lines.length > 0 && lines.at(-1) === '') lines.pop()
  const rows: ParsedDiffRow[] = []
  const seen = new Map<string, number>()
  let oldCursor: number | null = null
  let newCursor: number | null = null
  let inHunk = false
  let currentHunkHeader: string | null = null

  for (const line of lines) {
    let kind: DiffLineKind = 'ctx'
    let oldLine: number | null = null
    let newLine: number | null = null
    let newLineAnchor: number | null = null

    const hunk = HUNK_HEADER_RE.exec(line)
    if (hunk) {
      kind = 'hunk'
      inHunk = true
      oldCursor = Number(hunk[1])
      newCursor = Number(hunk[2])
      currentHunkHeader = stripTrailingCr(line)
    } else if (line.startsWith('diff --git ')) {
      kind = 'meta'
      inHunk = false
      oldCursor = null
      newCursor = null
      currentHunkHeader = null
    } else if (!inHunk) {
      kind = isMetaLine(line) ? 'meta' : 'ctx'
    } else if (line.startsWith('\\ ')) {
      kind = 'meta'
    } else if (line.startsWith('+')) {
      kind = 'add'
      if (newCursor !== null) {
        newLine = newCursor
        newLineAnchor = newCursor
        newCursor += 1
      }
    } else if (line.startsWith('-')) {
      kind = 'del'
      if (oldCursor !== null) {
        oldLine = oldCursor
        oldCursor += 1
      }
      if (newCursor !== null) {
        newLineAnchor = newCursor
      }
    } else {
      kind = 'ctx'
      if (oldCursor !== null) {
        oldLine = oldCursor
        oldCursor += 1
      }
      if (newCursor !== null) {
        newLine = newCursor
        newLineAnchor = newCursor
        newCursor += 1
      }
    }

    const baseKey = `${kind}:${oldLine ?? ''}:${newLine ?? ''}:${line}`
    const count = (seen.get(baseKey) ?? 0) + 1
    seen.set(baseKey, count)
    rows.push({
      key: `${baseKey}#${count}`,
      index: rows.length,
      kind,
      oldLine,
      newLine,
      newLineAnchor,
      hunkHeader: currentHunkHeader,
      text: line,
    })
  }
  return rows
}

function safeBacktickFence(body: string): string {
  let maxRun = 2
  const matches = body.match(/`+/g)
  if (matches) {
    for (const run of matches) {
      if (run.length > maxRun) maxRun = run.length
    }
  }
  return '`'.repeat(maxRun + 1)
}

function wrapInlineCode(value: string): string {
  let maxRun = 0
  const matches = value.match(/`+/g)
  if (matches) {
    for (const run of matches) {
      if (run.length > maxRun) maxRun = run.length
    }
  }
  const delim = '`'.repeat(maxRun + 1)
  const needsPad =
    value.startsWith('`') ||
    value.endsWith('`') ||
    (value.startsWith(' ') && value.endsWith(' ') && value.trim().length > 0)
  return needsPad ? `${delim} ${value} ${delim}` : `${delim}${value}${delim}`
}

/**
 * Formats selected diff rows into a structured Composer markdown quote.
 * Returns `null` when no quotable (`add`/`del`/`ctx`) rows are selected.
 */
export function formatDiffQuote({
  path,
  rows,
  selectedIndices,
}: {
  path: string
  rows: readonly ParsedDiffRow[]
  selectedIndices: readonly number[]
}): DiffQuotePayload | null {
  const uniqueSorted = Array.from(new Set(selectedIndices))
    .filter((idx) => Number.isInteger(idx) && idx >= 0 && idx < rows.length)
    .sort((a, b) => a - b)

  const selectedRows = uniqueSorted
    .map((idx) => rows[idx]!)
    .filter(isQuotableDiffRow)

  if (selectedRows.length === 0) return null

  const cleanPath = path.trim() || 'diff'
  const isDiff = selectedRows.some((row) => row.kind === 'del')

  if (!isDiff) {
    const newLines = selectedRows
      .map((row) => row.newLine)
      .filter((n): n is number => n !== null && n > 0)
    const startLine = newLines[0]
    const endLine = newLines.at(-1)
    const rangeSuffix =
      startLine !== undefined && endLine !== undefined
        ? startLine === endLine
          ? `L${startLine}`
          : `L${startLine}-L${endLine}`
        : ''
    const rangeLabel =
      startLine !== undefined && endLine !== undefined
        ? startLine === endLine
          ? `L${startLine}`
          : `L${startLine}–L${endLine}`
        : `${selectedRows.length}L`
    const reference = rangeSuffix ? `${cleanPath}:${rangeSuffix}` : cleanPath
    const body = selectedRows
      .map((row) => stripTrailingCr(splitDiffRowText(row).body))
      .join('\n')
    const rawLang = languageFromPath(cleanPath)
    const fenceLang = rawLang && rawLang !== 'text' ? rawLang : ''
    const fence = safeBacktickFence(body)
    const markdown = `${wrapInlineCode(reference)}\n${fence}${fenceLang}\n${body}\n${fence}`
    return {
      path: cleanPath,
      reference,
      rangeLabel,
      isDiff: false,
      lineCount: selectedRows.length,
      markdown,
    }
  }

  const anchors = selectedRows
    .map((row) => row.newLineAnchor)
    .filter((n): n is number => n !== null && n > 0)
  const oldLines = selectedRows
    .map((row) => row.oldLine)
    .filter((n): n is number => n !== null && n > 0)

  let rangeSuffix = ''
  let rangeLabel = `${selectedRows.length}L`
  if (anchors.length > 0) {
    const start = Math.min(...anchors)
    const end = Math.max(...anchors)
    rangeSuffix = start === end ? `L${start}` : `L${start}-L${end}`
    rangeLabel = start === end ? `L${start}` : `L${start}–L${end}`
  } else if (oldLines.length > 0) {
    const start = Math.min(...oldLines)
    const end = Math.max(...oldLines)
    rangeLabel = start === end ? `−L${start}` : `−L${start}–L${end}`
  }

  const reference = rangeSuffix ? `${cleanPath}:${rangeSuffix}` : cleanPath
  const diffLines: string[] = []
  let lastHunkHeader: string | null = null
  for (const row of selectedRows) {
    if (row.hunkHeader && row.hunkHeader !== lastHunkHeader) {
      diffLines.push(row.hunkHeader)
      lastHunkHeader = row.hunkHeader
    }
    const { sign, body } = splitDiffRowText(row)
    const prefix =
      sign || (row.kind === 'add' ? '+' : row.kind === 'del' ? '-' : ' ')
    diffLines.push(`${prefix}${stripTrailingCr(body)}`)
  }
  const body = diffLines.join('\n')
  const fence = safeBacktickFence(body)
  const markdown = `${wrapInlineCode(reference)}\n${fence}diff\n${body}\n${fence}`

  return {
    path: cleanPath,
    reference,
    rangeLabel,
    isDiff: true,
    lineCount: selectedRows.length,
    markdown,
  }
}

/** Computes inclusive quotable row indices between `anchor` and `target`. */
export function selectQuotableRange(
  rows: readonly ParsedDiffRow[],
  anchor: number,
  target: number,
): number[] {
  const low = Math.max(0, Math.min(anchor, target))
  const high = Math.min(rows.length - 1, Math.max(anchor, target))
  const out: number[] = []
  for (let i = low; i <= high; i += 1) {
    if (isQuotableDiffRow(rows[i]!)) out.push(i)
  }
  return out
}

function isAtLeadingEdgeOfElement(
  container: Element,
  node: Node,
  offset: number,
): boolean {
  if (offset !== 0) return false
  let cur: Node | null = node
  while (cur && cur !== container) {
    if (cur.previousSibling) return false
    cur = cur.parentNode
  }
  return cur === container
}

function isAtTrailingEdgeOfElement(
  container: Element,
  node: Node,
  offset: number,
): boolean {
  const maxOffset =
    node.nodeType === 3
      ? (node.textContent?.length ?? 0)
      : node.childNodes.length
  if (offset < maxOffset) return false
  let cur: Node | null = node
  while (cur && cur !== container) {
    if (cur.nextSibling) return false
    cur = cur.parentNode
  }
  return cur === container
}

/**
 * Extracts ordered quotable diff row indices intersected by a native DOM text
 * selection inside `tableEl`, excluding zero-width leading/trailing boundary rows.
 */
export function extractSelectedDiffRowIndices(
  selection: Selection | null,
  tableEl: HTMLTableElement | null,
): number[] {
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
    return []
  }
  if (!tableEl) return []
  if (selection.toString().length === 0) return []

  const rowEls = tableEl.querySelectorAll<HTMLTableRowElement>(
    'tr[data-diff-quotable="true"][data-diff-row-index]',
  )
  if (rowEls.length === 0) return []

  const indices = new Set<number>()
  for (let r = 0; r < selection.rangeCount; r += 1) {
    const range = selection.getRangeAt(r)
    if (range.collapsed) continue
    for (const tr of rowEls) {
      const codeCell =
        tr.querySelector<HTMLElement>('[data-diff-code-cell="true"]') ?? tr
      if (!range.intersectsNode(codeCell)) continue
      if (
        tr.contains(range.endContainer) &&
        isAtLeadingEdgeOfElement(codeCell, range.endContainer, range.endOffset)
      ) {
        continue
      }
      if (
        tr.contains(range.startContainer) &&
        isAtTrailingEdgeOfElement(
          codeCell,
          range.startContainer,
          range.startOffset,
        )
      ) {
        continue
      }
      const rawIdx = Number(tr.dataset.diffRowIndex)
      if (Number.isInteger(rawIdx) && rawIdx >= 0) {
        indices.add(rawIdx)
      }
    }
  }
  return Array.from(indices).sort((a, b) => a - b)
}
