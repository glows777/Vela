/**
 * Pure scrollable-menu merge, row indexing, and command display-row helpers
 * shared between `main/herdr/` and `renderer/herdr/`.
 */

import type {
  HerdrApprovalContext,
  HerdrApprovalKind,
  HerdrApprovalOption,
  HerdrParsedApproval,
} from './herdr-interactions.ts'

const WIDE_RANGES: readonly (readonly [number, number])[] = [
  [0x1100, 0x115f],
  [0x2e80, 0x303e],
  [0x3041, 0x33ff],
  [0x3400, 0x4dbf],
  [0x4e00, 0x9fff],
  [0xa000, 0xa4cf],
  [0xac00, 0xd7a3],
  [0xf900, 0xfaff],
  [0xfe30, 0xfe4f],
  [0xff00, 0xff60],
  [0xffe0, 0xffe6],
  [0x20000, 0x3fffd],
]

/** Terminal display cell width for a single character or rough grapheme cluster. */
export function terminalCellWidth(grapheme: string): number {
  if (!grapheme) return 0
  const cp = grapheme.codePointAt(0)!
  if (cp < 0x80 && grapheme.length === 1) return 1
  if (
    grapheme.includes('\uFE0F') ||
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x2600 && cp <= 0x27bf && grapheme.includes('\uFE0F'))
  ) {
    return 2
  }
  for (const [lo, hi] of WIDE_RANGES) {
    if (cp >= lo && cp <= hi) return 2
  }
  return 1
}

/** Splits `text` into rough grapheme clusters (combining marks, VS, skin tones, ZWJ). */
export function splitPromptGraphemes(text: string): string[] {
  const out: string[] = []
  const chars = [...text]
  for (let i = 0; i < chars.length; ) {
    let cluster = chars[i]!
    i++
    while (i < chars.length) {
      const next = chars[i]!
      const cp = next.codePointAt(0)!
      if (
        (cp >= 0x0300 && cp <= 0x036f) ||
        (cp >= 0x1ab0 && cp <= 0x1aff) ||
        (cp >= 0x1dc0 && cp <= 0x1dff) ||
        (cp >= 0x20d0 && cp <= 0x20ff) ||
        (cp >= 0xfe00 && cp <= 0xfe0f) ||
        (cp >= 0xfe20 && cp <= 0xfe2f) ||
        (cp >= 0x1f3fb && cp <= 0x1f3ff)
      ) {
        cluster += next
        i++
        continue
      }
      if (cp === 0x200d && i + 1 < chars.length) {
        cluster += next + chars[i + 1]!
        i += 2
        continue
      }
      break
    }
    out.push(cluster)
  }
  return out
}

/** Counts terminal display cells taken by `text`. */
export function terminalCellsOf(text: string): number {
  let cells = 0
  for (const g of splitPromptGraphemes(text)) {
    cells += terminalCellWidth(g)
  }
  return cells
}

/** Estimates rendered line count for a command block wrapping around `maxCols` columns. */
export function countCommandDisplayRows(command: string, maxCols = 88): number {
  let total = 0
  for (const line of command.split('\n')) {
    const cells = terminalCellsOf(line)
    total += Math.max(1, Math.ceil(cells / maxCols))
  }
  return total
}

/** Returns the terminal row index of option `index`, accounting for an inline `Submit` row. */
export function rowOfApprovalOption(
  prompt: Pick<HerdrParsedApproval, 'submit'>,
  index: number,
): number {
  if (prompt.submit && index >= prompt.submit.row) {
    return index + 1
  }
  return index
}

function optionNumber(option: HerdrApprovalOption): number {
  if (!option.number || !/^\d+$/.test(option.number)) return -1
  return Number.parseInt(option.number, 10)
}

function scrollLabel(label: string): string {
  return label
    .trim()
    .replace(/[✓✔]+$/u, '')
    .trim()
}

function scrollUnion(
  prev: HerdrParsedApproval | null,
  now: HerdrParsedApproval | null,
): { merged: HerdrParsedApproval | null; ok: boolean } {
  if (
    !now ||
    !prev ||
    now.bare ||
    now.fromCall ||
    now.submit ||
    prev.submit ||
    !now.options?.length ||
    !prev.options?.length ||
    prev.title !== now.title
  ) {
    return { merged: now, ok: false }
  }

  const nowFirst = optionNumber(now.options[0]!)
  const prevFirst = optionNumber(prev.options[0]!)
  const nowLast = nowFirst + now.options.length - 1
  const prevLast = prevFirst + prev.options.length - 1
  if (
    nowFirst < 1 ||
    prevFirst < 1 ||
    prevLast + 1 < nowFirst ||
    nowLast + 1 < prevFirst
  ) {
    return { merged: now, ok: false }
  }

  for (const opt of now.options) {
    const idx = optionNumber(opt) - prevFirst
    if (
      idx >= 0 &&
      idx < prev.options.length &&
      scrollLabel(prev.options[idx]!.label) !== scrollLabel(opt.label)
    ) {
      return { merged: now, ok: false }
    }
  }

  if (nowFirst <= prevFirst && nowLast >= prevLast) {
    return { merged: now, ok: true }
  }

  const first = Math.min(nowFirst, prevFirst)
  const last = Math.max(nowLast, prevLast)
  const mergedOptions: HerdrApprovalOption[] = []
  for (let n = first; n <= last; n++) {
    const nowIdx = n - nowFirst
    if (nowIdx >= 0 && nowIdx < now.options.length) {
      mergedOptions.push(now.options[nowIdx]!)
      continue
    }
    const prevOpt = prev.options[n - prevFirst]!
    mergedOptions.push({ ...prevOpt, selected: false })
  }

  const moreAbove = first - 1
  const moreBelow = Math.max(0, nowLast + (now.moreBelow ?? 0) - last)
  let cursor = -1
  for (let i = 0; i < mergedOptions.length; i++) {
    if (mergedOptions[i]!.selected) {
      cursor = rowOfApprovalOption(now, i)
      break
    }
  }

  const { moreAbove: _prevAbove, moreBelow: _prevBelow, ...restNow } = now
  return {
    merged: {
      ...restNow,
      options: mergedOptions,
      ...(moreAbove > 0 ? { moreAbove } : {}),
      ...(moreBelow > 0 ? { moreBelow } : {}),
      cursor,
    },
    ok: true,
  }
}

/**
 * Merges a newly read scrolled menu window (`now`) with previously seen rows (`prev`)
 * of the same numbered list (e.g. Claude Code `/model`), accumulating rows cleanly.
 */
export function mergeScrolledApproval(
  prev: HerdrParsedApproval | null,
  now: HerdrParsedApproval | null,
): HerdrParsedApproval | null {
  return scrollUnion(prev, now).merged
}

/** Reports whether `a` and `b` represent windows of the same scrollable numbered list. */
export function sameScrolledApprovalList(
  a: HerdrParsedApproval | null,
  b: HerdrParsedApproval | null,
): boolean {
  if (!a || !b) return false
  const totalHidden =
    (a.moreAbove ?? 0) +
    (a.moreBelow ?? 0) +
    (b.moreAbove ?? 0) +
    (b.moreBelow ?? 0)
  if (totalHidden === 0) return false
  return scrollUnion(a, b).ok
}

type SerializedPromptIdentity = {
  kind: HerdrApprovalKind
  mode: HerdrParsedApproval['mode']
  title: string
  options?: { number?: string; label: string; keys: string[] }[]
  submit?: { label: string; row: number }
  context?: HerdrApprovalContext
  bare?: boolean
  fromCall?: boolean
  moreAbove?: number
  moreBelow?: number
}

const MAX_PROMPT_KEY_CONTEXT_CHARS = 8_192

function boundContextField(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  return value.length <= MAX_PROMPT_KEY_CONTEXT_CHARS
    ? value
    : value.slice(0, MAX_PROMPT_KEY_CONTEXT_CHARS)
}

/**
 * Serializes the compact identity of a parsed approval prompt (including merged
 * scrolled option lists and `moreAbove`/`moreBelow` bounds) for live-screen re-verification.
 */
export function encodeApprovalPromptKey(parsed: HerdrParsedApproval): string {
  const payload: SerializedPromptIdentity = {
    kind: parsed.kind,
    mode: parsed.mode,
    title: parsed.title,
    ...(parsed.options
      ? {
          options: parsed.options.map((o) => ({
            ...(o.number ? { number: o.number } : {}),
            label: o.label,
            keys: o.keys,
          })),
        }
      : {}),
    ...(parsed.submit ? { submit: parsed.submit } : {}),
    ...(parsed.context
      ? {
          context: {
            title: parsed.context.title,
            detail: parsed.context.detail,
            notes: parsed.context.notes,
            ...(parsed.context.command !== undefined
              ? { command: boundContextField(parsed.context.command) }
              : {}),
            ...(parsed.context.queue ? { queue: parsed.context.queue } : {}),
            ...(parsed.context.clipped ? { clipped: true } : {}),
            ...(parsed.context.raw !== undefined
              ? { raw: boundContextField(parsed.context.raw) }
              : {}),
            ...(parsed.context.fromCall ? { fromCall: true } : {}),
          },
        }
      : {}),
    ...(parsed.bare ? { bare: true } : {}),
    ...(parsed.fromCall ? { fromCall: true } : {}),
    ...(parsed.moreAbove ? { moreAbove: parsed.moreAbove } : {}),
    ...(parsed.moreBelow ? { moreBelow: parsed.moreBelow } : {}),
  }
  return JSON.stringify(payload)
}
