/**
 * Fast, bounded line-level Myers/LCS diff with 1-based old/new line numbers
 * and collapsible unchanged context spans. Shared across inline `EditDiffView`,
 * per-turn changed-file stats, and cross-client renderers.
 */

export type LineDiffOp = 'context' | 'remove' | 'add'

export type LineDiffRow = {
  op: LineDiffOp
  oldLine: number | null
  newLine: number | null
  text: string
}

export type LineDiffResult = {
  rows: LineDiffRow[]
  added: number
  removed: number
  truncated: boolean
  totalRows: number
}

export type CollapsedDiffEntry =
  | ({ kind: 'line' } & LineDiffRow)
  | { kind: 'collapse'; startIndex: number; hiddenCount: number }

export type ComputeLineDiffOptions = {
  oldStart?: number
  newStart?: number
  /** Cap returned `rows` length for UI rendering; pass `Infinity` for full rows. */
  maxRows?: number
}

const MAX_MYERS_EDIT_DISTANCE = 400
const MAX_MYERS_TOTAL_LINES = 2400

/** Splits text into normalized LF lines; empty string yields `[]` so pure inserts have 0 removals. */
export function splitDiffLines(text: string | undefined): string[] {
  if (!text) return []
  const normalized = text.replace(/\r\n/g, '\n')
  const trimmed = normalized.endsWith('\n')
    ? normalized.slice(0, -1)
    : normalized
  return trimmed.split('\n')
}

type EditStep = 'context' | 'remove' | 'add'

/**
 * Computes an exact shortest edit script via Myers O((N+M)·D) algorithm.
 * Returns `null` when the edit distance exceeds `MAX_MYERS_EDIT_DISTANCE` so
 * callers can fall back to bounded block remove+add without stalling.
 */
function myersEditScript(
  oldLines: readonly string[],
  newLines: readonly string[],
): EditStep[] | null {
  const n = oldLines.length
  const m = newLines.length
  const maxD = Math.min(n + m, MAX_MYERS_EDIT_DISTANCE)
  const offset = maxD
  const size = maxD * 2 + 1
  const v = new Int32Array(size)
  const trace: Int32Array[] = []

  for (let d = 0; d <= maxD; d++) {
    trace.push(v.slice())
    for (let k = -d; k <= d; k += 2) {
      const idx = k + offset
      let x: number
      if (k === -d || (k !== d && v[idx - 1]! < v[idx + 1]!)) {
        x = v[idx + 1]!
      } else {
        x = v[idx - 1]! + 1
      }
      let y = x - k
      while (x < n && y < m && oldLines[x] === newLines[y]) {
        x++
        y++
      }
      v[idx] = x
      if (x >= n && y >= m) {
        return backtrackMyers(trace, n, m, offset)
      }
    }
  }
  return null
}

function backtrackMyers(
  trace: readonly Int32Array[],
  n: number,
  m: number,
  offset: number,
): EditStep[] {
  const reversed: EditStep[] = []
  let x = n
  let y = m

  for (let d = trace.length - 1; d > 0; d--) {
    const prevV = trace[d]!
    const k = x - y
    let prevK: number
    if (
      k === -d ||
      (k !== d && prevV[k - 1 + offset]! < prevV[k + 1 + offset]!)
    ) {
      prevK = k + 1
    } else {
      prevK = k - 1
    }
    const prevX = prevV[prevK + offset]!
    const prevY = prevX - prevK

    while (x > prevX && y > prevY) {
      reversed.push('context')
      x--
      y--
    }
    if (x === prevX) {
      reversed.push('add')
      y--
    } else {
      reversed.push('remove')
      x--
    }
  }

  while (x > 0 && y > 0) {
    reversed.push('context')
    x--
    y--
  }
  while (x > 0) {
    reversed.push('remove')
    x--
  }
  while (y > 0) {
    reversed.push('add')
    y--
  }

  reversed.reverse()
  return reversed
}

/**
 * Computes a bounded Myers shortest edit script between two string sequences
 * (lines or inline tokens) after O(N) common prefix/suffix trimming.
 */
export function computeSequenceDiff(
  oldItems: readonly string[],
  newItems: readonly string[],
): {
  prefix: number
  suffix: number
  midSteps: EditStep[] | null
} {
  let prefix = 0
  const minLen = Math.min(oldItems.length, newItems.length)
  while (prefix < minLen && oldItems[prefix] === newItems[prefix]) {
    prefix++
  }
  let suffix = 0
  while (
    suffix < minLen - prefix &&
    oldItems[oldItems.length - 1 - suffix] ===
      newItems[newItems.length - 1 - suffix]
  ) {
    suffix++
  }

  const oldMid = oldItems.slice(prefix, oldItems.length - suffix)
  const newMid = newItems.slice(prefix, newItems.length - suffix)

  let midSteps: EditStep[] | null = null
  if (oldMid.length === 0 && newMid.length === 0) {
    midSteps = []
  } else if (oldMid.length === 0) {
    midSteps = new Array<EditStep>(newMid.length).fill('add')
  } else if (newMid.length === 0) {
    midSteps = new Array<EditStep>(oldMid.length).fill('remove')
  } else if (oldMid.length + newMid.length <= MAX_MYERS_TOTAL_LINES) {
    midSteps = myersEditScript(oldMid, newMid)
  }

  return { prefix, suffix, midSteps }
}

/**
 * Computes a line-level Myers/LCS diff between `oldText` and `newText` with
 * 1-based line numbers (`oldStart`/`newStart`), exact `added`/`removed` counts,
 * and a bounded display row limit for very large edits.
 */
export function computeLineDiff(
  oldText: string | undefined,
  newText: string | undefined,
  options?: ComputeLineDiffOptions,
): LineDiffResult {
  const oldLines = splitDiffLines(oldText)
  const newLines = splitDiffLines(newText)
  const oldStart =
    options?.oldStart &&
    Number.isFinite(options.oldStart) &&
    options.oldStart > 0
      ? Math.floor(options.oldStart)
      : 1
  const newStart =
    options?.newStart &&
    Number.isFinite(options.newStart) &&
    options.newStart > 0
      ? Math.floor(options.newStart)
      : oldStart
  const maxRows = options?.maxRows ?? 600

  const { prefix, suffix, midSteps } = computeSequenceDiff(oldLines, newLines)
  const oldMid = oldLines.slice(prefix, oldLines.length - suffix)
  const newMid = newLines.slice(prefix, newLines.length - suffix)

  const rows: LineDiffRow[] = []
  let added = 0
  let removed = 0
  let totalRows = 0
  let oldCursor = oldStart
  let newCursor = newStart

  const pushRow = (
    op: LineDiffOp,
    oLine: number | null,
    nLine: number | null,
    text: string,
  ) => {
    totalRows++
    if (op === 'add') added++
    else if (op === 'remove') removed++
    if (rows.length < maxRows) {
      rows.push({ op, oldLine: oLine, newLine: nLine, text })
    }
  }

  for (let i = 0; i < prefix; i++) {
    pushRow('context', oldCursor++, newCursor++, oldLines[i]!)
  }

  if (midSteps) {
    let oi = 0
    let ni = 0
    for (const step of midSteps) {
      if (step === 'context') {
        pushRow('context', oldCursor++, newCursor++, oldMid[oi++]!)
        ni++
      } else if (step === 'remove') {
        pushRow('remove', oldCursor++, null, oldMid[oi++]!)
      } else {
        pushRow('add', null, newCursor++, newMid[ni++]!)
      }
    }
  } else {
    for (const line of oldMid) {
      pushRow('remove', oldCursor++, null, line)
    }
    for (const line of newMid) {
      pushRow('add', null, newCursor++, line)
    }
  }

  for (let i = oldLines.length - suffix; i < oldLines.length; i++) {
    pushRow('context', oldCursor++, newCursor++, oldLines[i]!)
  }

  return {
    rows,
    added,
    removed,
    truncated: totalRows > rows.length,
    totalRows,
  }
}

/**
 * Collapses long runs of unchanged context lines outside a `contextLines` window
 * around each change, avoiding noisy 1-line collapses.
 */
export function collapseLineDiff(
  rows: readonly LineDiffRow[],
  contextLines = 3,
): CollapsedDiffEntry[] {
  if (rows.length === 0) return []
  const keep = new Uint8Array(rows.length)
  let hasChange = false

  for (let i = 0; i < rows.length; i++) {
    if (rows[i]!.op === 'context') continue
    hasChange = true
    const from = Math.max(0, i - contextLines)
    const to = Math.min(rows.length - 1, i + contextLines)
    for (let j = from; j <= to; j++) keep[j] = 1
  }

  if (!hasChange) {
    const shown = Math.min(rows.length, contextLines)
    if (rows.length - shown < 2) {
      return rows.map((row) => ({ kind: 'line', ...row }))
    }
    const out: CollapsedDiffEntry[] = rows
      .slice(0, shown)
      .map((row) => ({ kind: 'line', ...row }))
    out.push({
      kind: 'collapse',
      startIndex: shown,
      hiddenCount: rows.length - shown,
    })
    return out
  }

  const out: CollapsedDiffEntry[] = []
  let i = 0
  while (i < rows.length) {
    if (keep[i]) {
      out.push({ kind: 'line', ...rows[i]! })
      i++
      continue
    }
    const start = i
    while (i < rows.length && !keep[i]) i++
    const hidden = i - start
    if (hidden < 2) {
      for (let j = start; j < i; j++) {
        out.push({ kind: 'line', ...rows[j]! })
      }
    } else {
      out.push({ kind: 'collapse', startIndex: start, hiddenCount: hidden })
    }
  }
  return out
}
