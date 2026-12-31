/**
 * Single-pass terminal screen preparation (ANSI stripping, line splitting,
 * `<hc>...</hc>` note blanking, and non-empty row indexing) with bounded LRU
 * memoization so multiple predicates inspecting the same frame strip ANSI once.
 */

import { stripAnsi } from '../ansi.ts'
import { blankHcNotes } from '../approval-prompt-helpers.ts'

export type NonEmptyRow = {
  readonly text: string
  readonly index: number
}

export type PreparedScreen = {
  readonly raw: string
  /** ANSI-stripped (`screen` mode) rows, right-trimmed, `<hc>` preserved (for composer extraction). */
  readonly cleanRows: readonly string[]
  /** Raw ANSI rows, right-trimmed (for SGR dim detection). */
  readonly rawRows: readonly string[]
  /** ANSI-stripped rows with `<hc>...</hc>` notes blanked (for dialog, overlay, and input-box checks). */
  readonly ownRows: readonly string[]
  /** Non-empty rows of `ownRows` with their original line indices. */
  readonly nonEmptyOwn: readonly NonEmptyRow[]
}

const MAX_PREPARED_CACHE_ENTRIES = 64
const preparedCache = new Map<string, PreparedScreen>()

const EMPTY_PREPARED: PreparedScreen = {
  raw: '',
  cleanRows: [],
  rawRows: [],
  ownRows: [],
  nonEmptyOwn: [],
}

const TEST_RESET_HOOKS_KEY = Symbol.for('vela.test.afterEachResetHooks')
const testResetHooks = (
  globalThis as Record<symbol, Set<() => void> | undefined>
)[TEST_RESET_HOOKS_KEY]
testResetHooks?.add(() => {
  preparedCache.clear()
})

export function clearPreparedScreenCache(): void {
  preparedCache.clear()
}

/**
 * Strips ANSI escape sequences and blanks `<hc>...</hc>` notes once per unique
 * raw screen string, returning a cached `PreparedScreen` on repeat reads.
 */
export function prepareScreen(raw: string): PreparedScreen {
  if (!raw) return EMPTY_PREPARED
  const cached = preparedCache.get(raw)
  if (cached) {
    // Refresh LRU order.
    preparedCache.delete(raw)
    preparedCache.set(raw, cached)
    return cached
  }

  const cleanRows = stripAnsi(raw, 'screen')
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
  const rawRows = raw.split(/\r?\n/).map((line) => line.trimEnd())
  const ownRows = blankHcNotes(cleanRows)
  const nonEmptyOwn: NonEmptyRow[] = []
  for (let i = 0; i < ownRows.length; i++) {
    if (ownRows[i]!.trim() !== '') {
      nonEmptyOwn.push({ text: ownRows[i]!, index: i })
    }
  }

  const prepared: PreparedScreen = {
    raw,
    cleanRows,
    rawRows,
    ownRows,
    nonEmptyOwn,
  }

  if (preparedCache.size >= MAX_PREPARED_CACHE_ENTRIES) {
    const oldest = preparedCache.keys().next().value
    if (oldest !== undefined) preparedCache.delete(oldest)
  }
  preparedCache.set(raw, prepared)
  return prepared
}
