/**
 * Pure column/side-panel detection, panel context extraction, and
 * transcript-alignment text helpers for Herdr terminal approval parsing.
 */

import {
  splitPromptGraphemes,
  terminalCellsOf,
  terminalCellWidth,
} from '../../shared/herdr-approval-scroll.ts'
import type { HerdrApprovalContext } from '../../shared/herdr-interactions.ts'
import { allIn, isRule, trimFrame } from './screen-state/prepared.ts'

export { isRule, trimFrame }

const QUEUE_SUFFIX_RE = /^(.+?)(\s+)(\d+)\s+of\s+(\d+)$/
const DIVIDER_RE = /[│┃║]/

export function prefixColumns(line: string, columns: number): string {
  let col = 0
  let out = ''
  for (const ch of splitPromptGraphemes(line)) {
    col += terminalCellWidth(ch)
    if (col > columns) break
    out += ch
  }
  return out
}

function pickTop(
  map: Iterable<readonly [number, number]>,
  accept?: (c: number) => boolean,
) {
  let col = -1
  let count = 0
  for (const [c, n] of map)
    if ((!accept || accept(c)) && (n > count || (n === count && c < col))) {
      col = c
      count = n
    }
  return { col, count }
}

export function dividerColumn(lines: readonly string[]): number | null {
  if (!lines.some((l) => DIVIDER_RE.test(l))) return null
  const [hits, texted, righted] = [
    new Map<number, number>(),
    new Map<number, number>(),
    new Map<number, number>(),
  ]
  const inc = (m: Map<number, number>, k: number) =>
    m.set(k, (m.get(k) ?? 0) + 1)
  let rows = 0
  for (const line of lines) {
    if (!line.trim()) continue
    rows++
    if (!DIVIDER_RE.test(line)) continue
    let col = 0
    let seenLeft = false
    const pending: number[] = []
    for (const ch of splitPromptGraphemes(line)) {
      if (ch === '│' || ch === '┃' || ch === '║') {
        if (col > 0) {
          inc(hits, col)
          pending.push(col)
        }
        if (seenLeft) inc(texted, col)
      } else if (ch.trim()) {
        seenLeft = true
        for (const pc of pending) inc(righted, pc)
        pending.length = 0
      }
      col += terminalCellWidth(ch)
    }
  }
  const top = pickTop(
    hits,
    (c) => (texted.get(c) ?? 0) >= 2 && (righted.get(c) ?? 0) >= 2,
  )
  return rows < 4 || top.col < 0 || top.count * 2 < rows ? null : top.col
}

export function panelColumn(lines: readonly string[]): number | null {
  if (lines.filter((l) => l.length * 2 >= 40).length < 6) return null
  const hits = new Map<number, number>()
  let rows = 0
  for (const line of lines) {
    if (!line.trim()) continue
    rows++
    if (line.length * 2 < 40) continue
    let col = 0
    let gap = 0
    for (const ch of splitPromptGraphemes(line)) {
      if (!ch.trim()) gap++
      else {
        if (col >= 40 && (gap >= 2 || gap === col))
          hits.set(col, (hits.get(col) ?? 0) + 1)
        gap = 0
      }
      col += terminalCellWidth(ch)
    }
  }
  const top = pickTop(hits)
  return top.col < 0 ||
    top.count < 6 ||
    top.count * 4 < rows ||
    top.count < pickTop(hits, (c) => Math.abs(c - top.col) > 1).count * 2
    ? null
    : top.col
}

function splitQueue(line: string, cells: number, width: number) {
  const m = QUEUE_SUFFIX_RE.exec(line)
  const title = m?.[1]?.trim() ?? ''
  if (!m || !title) return { title: line, queue: '' }
  const [n, total] = [Number(m[3]), Number(m[4])]
  return n < 1 ||
    total < 2 ||
    n > total ||
    (m[2]!.length < 2 && (width <= 0 || cells < width - 2))
    ? { title: line, queue: '' }
    : { title, queue: `${n} of ${total}` }
}

export function promptQueueIndex(queue: string | undefined): number {
  const m = queue ? /^(\d+)\s+of\s+(\d+)$/.exec(queue.trim()) : null
  const [n, total] = m ? [Number(m[1]), Number(m[2])] : [0, 0]
  return n >= 1 && total >= 2 && n <= total ? n : 0
}

export function stripPromptQueueFromRaw(
  raw: string,
  queue: string | undefined,
): string {
  if (!queue) return raw
  const nl = raw.indexOf('\n')
  let first = (nl >= 0 ? raw.slice(0, nl) : raw).replace(/ +$/, '')
  if (first.endsWith(queue))
    first = first.slice(0, -queue.length).replace(/ +$/, '')
  return nl < 0 ? first : `${first}\n${raw.slice(nl + 1)}`
}

function edgeCells(s: string, fromEnd: boolean): number {
  const gs = splitPromptGraphemes(s)
  let cells = 0
  for (
    let i = fromEnd ? gs.length - 1 : 0;
    fromEnd ? i >= 0 : i < gs.length;
    i += fromEnd ? -1 : 1
  ) {
    if (!gs[i]!.trim()) break
    cells += terminalCellWidth(gs[i]!)
  }
  return cells
}

export function extractPromptContext(
  raw: readonly string[],
  q: number,
): HerdrApprovalContext | null {
  let i = q - 1
  while (i >= 0 && !(raw[i]!.trim() && allIn(raw[i]!.trim(), '─━═╭╮'))) i--
  const clipped = i < 0
  const region = raw.slice(i + 1, q)
  const boxed = clipped
    ? region.some((l) => l.trim()) &&
      region.every((l) => {
        const t = l.trim()
        return (
          !t || (t.startsWith('│') && t.endsWith('│') && [...t].length >= 2)
        )
      })
    : raw[i]!.trim().startsWith('╭')

  const ruleRows = raw
    .slice(Math.max(i, 0), q)
    .filter((l) => l.trim() && allIn(l.trim(), '─━═╭╮╌┄┈╍'))
  const width = Math.max(
    1,
    Math.max(
      0,
      ...(ruleRows.length > 0 ? ruleRows : raw).map((l) =>
        terminalCellsOf(l.replace(/ +$/, '')),
      ),
    ) - 1,
  )

  type Row = { text: string; cells: number }
  type Block = { quoted: boolean; indented: boolean; rows: Row[] }
  const blocks: Block[] = []
  let open = false
  for (const orig of region) {
    let line = orig.replace(/ +$/, '')
    let edge = width
    if (boxed) {
      const lead = line.length - line.trimStart().length
      line = line.slice(lead).replace(/^│/, '')
      if (line.endsWith('│')) {
        line = line.slice(0, -1)
        edge = width - 2
      }
      line = `${' '.repeat(lead + 1)}${line.replace(/ +$/, '')}`
    }
    const t = line.trim()
    if (!t || allIn(t, '╌┄┈╍')) {
      open = false
      continue
    }
    const quoted = t.startsWith('│')
    const row: Row = {
      text: quoted ? t.slice(t.startsWith('│ ') ? 2 : 1) : t,
      cells: terminalCellsOf(line) + (width - edge),
    }
    if (open && blocks.at(-1)?.quoted === quoted) blocks.at(-1)!.rows.push(row)
    else {
      blocks.push({
        quoted,
        indented: (boxed ? /^ {4}/ : /^ {3}/).test(line),
        rows: [row],
      })
      open = true
    }
  }
  if (blocks.length === 0) return null

  const unwrap = (rows: readonly Row[]) =>
    rows.reduce<string[]>((out, r, k) => {
      const prev = rows[k - 1]
      if (prev && prev.cells + 1 + edgeCells(r.text, false) > width) {
        const full =
          prev.cells +
            terminalCellWidth(splitPromptGraphemes(r.text)[0] ?? '') >
          width
        out[out.length - 1] +=
          (full &&
          edgeCells(prev.text, true) + edgeCells(r.text, false) > width - 4
            ? ''
            : ' ') + r.text
      } else out.push(r.text)
      return out
    }, [])
  const prose = (b: Block) => b.rows.map((r) => r.text.trim()).join(' ')
  const rawCtx = (): HerdrApprovalContext | null => {
    let [lo, hi] = [0, region.length]
    while (lo < hi && !region[lo]!.trim()) lo++
    while (hi > lo && !region[hi - 1]!.trim()) hi--
    if (lo === hi) return null
    const slice = region.slice(lo, hi)
    const indent = Math.min(
      ...slice
        .filter((r) => r.trim())
        .map((r) => r.length - r.trimStart().length),
    )
    const r0 = blocks[0]?.rows[0]
    const queue = r0 ? splitQueue(r0.text, r0.cells, width).queue : ''
    return {
      title: '',
      detail: [],
      notes: [],
      ...(queue ? { queue } : {}),
      ...(clipped ? { clipped: true } : {}),
      raw: slice
        .map((r) => {
          const l = r.replace(/ +$/, '')
          return indent > 0 && l.length >= indent
            ? l.slice(indent)
            : l.trimStart()
        })
        .join('\n'),
    }
  }

  const ctx: HerdrApprovalContext = {
    title: '',
    detail: [],
    notes: [],
    ...(clipped ? { clipped: true } : {}),
  }
  let rest = blocks
  if (!clipped || (!blocks[0]!.quoted && !(boxed && blocks[0]!.indented))) {
    if (blocks[0]!.quoted) return rawCtx()
    if (clipped) ctx.detail.push(...unwrap(blocks[0]!.rows))
    else {
      const r0 = blocks[0]!.rows[0]!
      const s = splitQueue(r0.text, r0.cells, width)
      if (s.queue) {
        ctx.title = s.title
        ctx.queue = s.queue
        if (blocks[0]!.rows.length > 1)
          ctx.detail.push(...unwrap(blocks[0]!.rows.slice(1)))
      } else {
        const head = unwrap(blocks[0]!.rows)
        ctx.title = head[0] ?? ''
        ctx.detail.push(...head.slice(1))
      }
    }
    rest = blocks.slice(1)
  }

  const cmdIdx = rest.findIndex((b) => b.quoted)
  if (cmdIdx >= 0) {
    ctx.command = unwrap(rest[cmdIdx]!.rows).join('\n')
    ctx.detail.push(...rest.slice(0, cmdIdx).map(prose))
    ctx.notes.push(...rest.slice(cmdIdx + 1).map(prose))
    return ctx
  }
  if (boxed && rest[0]?.indented) {
    ctx.command = clipped
      ? unwrap(rest[0].rows).join('\n')
      : rest[0].rows[0]!.text
    if (!clipped) ctx.detail.push(...rest[0].rows.slice(1).map((r) => r.text))
    ctx.notes.push(...rest.slice(1).map(prose))
    return ctx
  }
  return rawCtx()
}

export const alignBare = (s: string) => s.replace(/\s+/g, '')
export const alignFlat = (s: string) => alignBare(s).replace(/[│┃║]/gu, '')
export const trimPromptEllipsis = (s: string) =>
  s.endsWith('…') ? s.slice(0, -1) : s.endsWith('...') ? s.slice(0, -3) : s

export function alignCommandMatches(rawSeen: string, whole: string): boolean {
  const tokens = trimPromptEllipsis(rawSeen)
    .split(/\s+/)
    .map(trimPromptEllipsis)
    .filter(Boolean)
  let pos = 0
  for (const tok of tokens) {
    const idx = whole.indexOf(tok, pos)
    if (idx < 0) return false
    pos = idx + tok.length
  }
  return tokens.length > 0 && pos > 0
}
