/**
 * Shared pure text, frame, column, input-box, and context-extraction helpers
 * for Herdr terminal approval and dialog screen parsing.
 */

import {
  splitPromptGraphemes,
  terminalCellsOf,
  terminalCellWidth,
} from '../../shared/herdr-approval-scroll.ts'
import type { HerdrApprovalContext } from '../../shared/herdr-interactions.ts'
import { stripAnsi } from './ansi.ts'

export const PROMPT_HINT_RE =
  /(?:(?:\b(?:enter|return)\b|⏎|↵)\s*(?:to\s+)?(?:select|confirm|continue|submit|choose|toggle)\b|\besc(?:ape)?\b\s*(?:to\s+)?(?:cancel|go back|back|close|dismiss|exit|skip)\b)/i
export const ESC_RE = /\besc(?:ape)?\b/i
export const PAREN_RE = /\([^()]*\)/g
export const SPACE_TOGGLE_RE = /\bspace\s+(?:to\s+)?toggle\b/i
export const QUESTION_HEADER_RE = /^Question \d+\/\d+\b/
export const NUMBERED_ROW_EXT_RE =
  /^([❯›>▸•]\s*)?([↑↓]\s*)?(\d{1,3})[.)](?:\s+(.+))?$/
const AGY_BAR_RE = /^\s*┃/
const AGY_SUBAGENT_KEYS_RE = /^ctrl\+k approve\b.*\balt\+j manage\b/i
export const AGY_RULE_ONLY_RE = /^[─━═]{3,}$/

const HC_OPEN_RE = /<hc(\s[^>]*)?>/
const AGY_TASK_RE =
  /^(?:[●○◉◌•](?:\s|\s*\[\d{1,2}:\d{2}(?::\d{2})?\]\s)|[↑↓]\s+\d+\s+more\b)/u
const AGY_FOOTER_RE = /^(?:\? for shortcuts|Press up to edit queued messages)\b/
const PROMPT_QUEUE_SUFFIX_RE = /^(.+?)(\s+)(\d+)\s+of\s+(\d+)$/
const INDENTED_3_RE = /^ {3}/
const PANEL_MIN_COLUMN = 40

export function trimFrame(line: string): string {
  return line.replace(/^[\s│┃║]+|[\s│┃║]+$/gu, '')
}

export function stripFrameLeft(line: string): string {
  const trimmed = line.replace(/^ +/, '')
  for (const edge of ['│', '┃', '║']) {
    if (trimmed.startsWith(edge)) return trimmed.slice(edge.length)
  }
  return line
}

export function allIn(str: string, chars: string): boolean {
  for (const ch of str) {
    if (!chars.includes(ch)) return false
  }
  return true
}

export function isRule(trimmed: string): boolean {
  return [...trimmed].length >= 3 && allIn(trimmed, '─━═')
}

function isBoxEdge(trimmed: string): boolean {
  if (isRule(trimmed)) return true
  const runes = [...trimmed]
  if (runes.length < 3) return false
  const first = runes[0]!
  const last = runes[runes.length - 1]!
  return (
    (first === '╭' || first === '╰') &&
    (last === '╮' || last === '╯') &&
    allIn(runes.slice(1, -1).join(''), '─━')
  )
}

function isPromptRow(trimmed: string): boolean {
  for (const prefix of ['>', '❯', '›']) {
    if (!trimmed.startsWith(prefix)) continue
    const rest = trimmed.slice(prefix.length)
    return rest === '' || /^\s/u.test(rest)
  }
  return false
}

/**
 * Blanks `<hc>...</hc>` quoted messages on screen while preserving row indices
 * so another terminal's prompt text quoted inside `<hc from="t2">` never fakes a dialog.
 */
export function blankHcNotes(lines: readonly string[]): string[] {
  let out: string[] | null = null
  let inside = false
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    let blank = false
    if (inside) {
      if (isRule(trimFrame(line))) {
        inside = false
      } else {
        blank = true
        inside = !line.includes('</hc>')
      }
    } else {
      const match = HC_OPEN_RE.exec(line)
      if (match) {
        blank = true
        inside = !line.slice(match.index + match[0].length).includes('</hc>')
      }
    }
    if (blank) {
      out ??= [...lines]
      out[i] = ''
    }
  }
  return out ?? [...lines]
}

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

/** Detects a vertical divider column with content on both left and right (e.g. preview side panel). */
export function dividerColumn(lines: readonly string[]): number | null {
  const hits = new Map<number, number>()
  const texted = new Map<number, number>()
  const righted = new Map<number, number>()
  const order: number[] = []
  let rows = 0

  for (const line of lines) {
    if (!line.trim()) continue
    rows++
    let col = 0
    let seenLeftText = false
    const pending: number[] = []
    for (const ch of splitPromptGraphemes(line)) {
      if (ch === '│' || ch === '┃' || ch === '║') {
        if (col > 0) {
          if (!hits.has(col)) order.push(col)
          hits.set(col, (hits.get(col) ?? 0) + 1)
          pending.push(col)
        }
        if (seenLeftText) {
          texted.set(col, (texted.get(col) ?? 0) + 1)
        }
      } else if (ch.trim()) {
        seenLeftText = true
        for (const pc of pending) {
          righted.set(pc, (righted.get(pc) ?? 0) + 1)
        }
        pending.length = 0
      }
      col += terminalCellWidth(ch)
    }
  }

  let top = -1
  let topN = 0
  for (const c of order) {
    const n = hits.get(c) ?? 0
    if (
      (texted.get(c) ?? 0) >= 2 &&
      (righted.get(c) ?? 0) >= 2 &&
      (n > topN || (n === topN && c < top))
    ) {
      top = c
      topN = n
    }
  }
  if (rows < 4 || top < 0 || topN * 2 < rows) return null
  return top
}

/** Detects an unbordered side panel aligned at a column >= 40 past a whitespace gap. */
export function panelColumn(lines: readonly string[]): number | null {
  const hits = new Map<number, number>()
  let rows = 0

  for (const line of lines) {
    if (!line.trim()) continue
    rows++
    let col = 0
    let gap = 0
    for (const ch of splitPromptGraphemes(line)) {
      if (!ch.trim()) {
        gap++
      } else {
        if (col >= PANEL_MIN_COLUMN && (gap >= 2 || gap === col)) {
          hits.set(col, (hits.get(col) ?? 0) + 1)
        }
        gap = 0
      }
      col += terminalCellWidth(ch)
    }
  }

  let top = -1
  let topN = 0
  let second = 0
  for (const [c, n] of hits) {
    if (n > topN || (n === topN && c < top)) {
      top = c
      topN = n
    }
  }
  for (const [c, n] of hits) {
    if ((c < top - 1 || c > top + 1) && n > second) {
      second = n
    }
  }
  if (top < 0 || topN < 6 || topN * 4 < rows || topN < second * 2) return null
  return top
}

export function hintRow(lines: readonly string[]): number {
  let seen = 0
  for (let i = lines.length - 1; i >= 0 && seen < 6; i--) {
    const t = trimFrame(lines[i]!)
    if (!t) continue
    seen++
    if (PROMPT_HINT_RE.test(t.replace(PAREN_RE, ''))) return i
  }
  return -1
}

function agyFooterRow(lines: readonly string[]): number {
  for (let i = lines.length - 1; i >= 0; i--) {
    const t = trimFrame(lines[i]!)
    if (!t) continue
    return AGY_FOOTER_RE.test(t) ? i : -1
  }
  return -1
}

export function hasAgySubagentApprovalRow(lines: readonly string[]): number {
  const floor = Math.max(0, lines.length - 40)
  for (let i = lines.length - 1; i >= floor; i--) {
    if (
      !AGY_BAR_RE.test(lines[i]!) ||
      !AGY_SUBAGENT_KEYS_RE.test(trimFrame(lines[i]!))
    ) {
      continue
    }
    for (let j = i + 1; j < lines.length; j++) {
      const next = trimFrame(lines[j]!)
      if (!next) continue
      if (AGY_RULE_ONLY_RE.test(next)) return i
      break
    }
    return -1
  }
  return -1
}

/** True when hint row `h` sits immediately beneath the agent's live input box. */
export function underInputBox(lines: readonly string[], h: number): boolean {
  let bottom = -1
  const ht = trimFrame(lines[h]!)
  if (ht.startsWith('───')) {
    bottom = h
  } else {
    let seen = 0
    for (let i = h - 1; i >= 0 && seen < 3; i--) {
      const t = trimFrame(lines[i]!)
      if (!t) continue
      seen++
      if (isRule(t)) {
        bottom = i
        break
      }
    }
  }
  for (let panels = 0; bottom >= 0 && panels < 3; panels++) {
    let top = -1
    for (let i = bottom - 1; i >= 0 && bottom - i <= 16; i--) {
      if (isRule(trimFrame(lines[i]!))) {
        top = i
        break
      }
    }
    if (top < 0) return false
    let tasks = false
    for (let j = top + 1; j < bottom; j++) {
      const t = trimFrame(lines[j]!)
      if (!t) continue
      if (AGY_TASK_RE.test(t)) {
        tasks = true
        continue
      }
      if (tasks) return false
      return isPromptRow(t)
    }
    if (!tasks) return false
    bottom = top
  }
  return false
}

/** True when the agent's input box appears below row `end`. */
export function inputBoxBelow(lines: readonly string[], end: number): boolean {
  const trimmed = lines.map(trimFrame)
  for (let i = end + 1; i < trimmed.length; i++) {
    if (!isBoxEdge(trimmed[i]!)) continue
    let j = i + 1
    while (j < trimmed.length && !trimmed[j]) j++
    if (
      j >= trimmed.length ||
      !isPromptRow(trimmed[j]!) ||
      NUMBERED_ROW_EXT_RE.test(trimmed[j]!)
    ) {
      continue
    }
    for (let k = j + 1; k < trimmed.length && k - i <= 10; k++) {
      if (isBoxEdge(trimmed[k]!)) return true
    }
  }
  return false
}

/** True when the screen ends with the agent's live input box (no modal/dialog replacing it). */
export function inputBoxShows(screen: string): boolean {
  const plain = stripAnsi(screen, 'screen')
  const lines = blankHcNotes(plain.split(/\r?\n/))
  if (hasAgySubagentApprovalRow(lines) >= 0) return false
  let h = hintRow(lines)
  if (h < 0) h = agyFooterRow(lines)
  return h >= 0 && underInputBox(lines, h)
}

/** Extracts right-aligned queue counter (`"1 of 3"`, `"5 of 16"`) from a panel title row. */
function splitPromptQueue(
  line: string,
  cells: number,
  width: number,
): { title: string; queue: string } {
  const m = PROMPT_QUEUE_SUFFIX_RE.exec(line)
  if (!m) return { title: line, queue: '' }
  const title = m[1]!.trim()
  if (!title) return { title: line, queue: '' }
  const n = Number.parseInt(m[3]!, 10)
  const total = Number.parseInt(m[4]!, 10)
  if (!Number.isSafeInteger(n) || !Number.isSafeInteger(total)) {
    return { title: line, queue: '' }
  }
  if (n < 1 || total < 2 || n > total) return { title: line, queue: '' }
  if (m[2]!.length < 2 && (width <= 0 || cells < width - 2)) {
    return { title: line, queue: '' }
  }
  return { title, queue: `${n} of ${total}` }
}

export function promptQueueIndex(queue: string | undefined): number {
  if (!queue) return 0
  const idx = queue.indexOf(' of ')
  if (idx < 0) return 0
  const n = Number.parseInt(queue.slice(0, idx).trim(), 10)
  const total = Number.parseInt(queue.slice(idx + 4).trim(), 10)
  if (
    !Number.isSafeInteger(n) ||
    !Number.isSafeInteger(total) ||
    n < 1 ||
    total < 2 ||
    n > total
  ) {
    return 0
  }
  return n
}

export function stripPromptQueueFromRaw(
  raw: string,
  queue: string | undefined,
): string {
  if (!queue) return raw
  const nl = raw.indexOf('\n')
  let first = nl >= 0 ? raw.slice(0, nl) : raw
  const rest = nl >= 0 ? raw.slice(nl + 1) : null
  const trimmed = first.replace(/ +$/, '')
  if (trimmed.endsWith(queue)) {
    first = trimmed.slice(0, trimmed.length - queue.length).replace(/ +$/, '')
  }
  return rest === null ? first : `${first}\n${rest}`
}

function firstWordCells(s: string): number {
  let cells = 0
  for (const g of splitPromptGraphemes(s)) {
    if (!g.trim()) break
    cells += terminalCellWidth(g)
  }
  return cells
}

function lastWordCells(s: string): number {
  const gs = splitPromptGraphemes(s)
  let cells = 0
  for (let i = gs.length - 1; i >= 0 && gs[i]!.trim(); i--) {
    cells += terminalCellWidth(gs[i]!)
  }
  return cells
}

function screenTextTrimmed(rows: readonly string[]): string {
  let lo = 0
  let hi = rows.length
  while (lo < hi && !rows[lo]!.trim()) lo++
  while (hi > lo && !rows[hi - 1]!.trim()) hi--
  if (lo === hi) return ''
  let indent = -1
  for (let i = lo; i < hi; i++) {
    const l = rows[i]!
    if (!l.trim()) continue
    const lead = l.length - l.trimStart().length
    if (indent < 0 || lead < indent) indent = lead
  }
  const out: string[] = []
  for (let i = lo; i < hi; i++) {
    const l = rows[i]!.replace(/ +$/, '')
    out.push(indent > 0 && l.length >= indent ? l.slice(indent) : l.trimStart())
  }
  return out.join('\n')
}

/**
 * Extracts structured panel context (`title`, `queue`, `detail`, `command`, `notes`,
 * `clipped`, `raw`) from screen rows above question row `q`.
 */
export function extractPromptContext(
  raw: readonly string[],
  q: number,
): HerdrApprovalContext | null {
  let i = q - 1
  while (i >= 0) {
    const t = raw[i]!.trim()
    if (t && allIn(t, '─━═╭╮')) break
    i--
  }
  const clipped = i < 0
  const region = raw.slice(i + 1, q)
  let boxed = !clipped && raw[i]!.trim().startsWith('╭')
  if (clipped) {
    let seen = false
    boxed = region.length > 0
    for (const l of region) {
      const t = l.trim()
      if (!t) continue
      seen = true
      if (!t.startsWith('│') || !t.endsWith('│') || [...t].length < 2) {
        boxed = false
        break
      }
    }
    boxed = boxed && seen
  }

  let width = 0
  for (let k = Math.max(i, 0); k < q; k++) {
    const l = raw[k]!
    const t = l.trim()
    if (t && allIn(t, '─━═╭╮╌┄┈╍')) {
      width = Math.max(width, terminalCellsOf(l.replace(/ +$/, '')))
    }
  }
  if (width === 0) {
    for (const l of raw) {
      width = Math.max(width, terminalCellsOf(l.replace(/ +$/, '')))
    }
  }
  width = Math.max(1, width - 1)

  type Row = { text: string; cells: number }
  type Block = { quoted: boolean; indented: boolean; rows: Row[] }
  const blocks: Block[] = []
  let open = false

  for (const originalLine of region) {
    let line = originalLine.replace(/ +$/, '')
    let edge = width
    let indented = INDENTED_3_RE.test(line)
    if (boxed) {
      const lead = line.length - line.trimStart().length
      line = line.slice(lead)
      if (line.startsWith('│')) line = line.slice(1)
      if (line.endsWith('│')) {
        line = line.slice(0, -1)
        edge = width - 2
      }
      indented = INDENTED_3_RE.test(line)
      line = `${' '.repeat(lead + 1)}${line.replace(/ +$/, '')}`
    }
    const t = line.trim()
    if (!t || allIn(t, '╌┄┈╍')) {
      open = false
      continue
    }
    const quoted = t.startsWith('│')
    let text = t
    if (quoted) {
      text = t.slice(1)
      if (text.startsWith(' ')) text = text.slice(1)
    }
    const row: Row = { text, cells: terminalCellsOf(line) + (width - edge) }
    if (open && blocks.length > 0 && blocks.at(-1)!.quoted === quoted) {
      blocks.at(-1)!.rows.push(row)
    } else {
      blocks.push({ quoted, indented, rows: [row] })
      open = true
    }
  }

  const unwrap = (rows: readonly Row[]): string[] => {
    const out: string[] = []
    for (let k = 0; k < rows.length; k++) {
      const r = rows[k]!
      if (k > 0) {
        const prev = rows[k - 1]!
        if (prev.cells + 1 + firstWordCells(r.text) > width) {
          const firstG = splitPromptGraphemes(r.text)[0] ?? ''
          const full = prev.cells + terminalCellWidth(firstG) > width
          const sep =
            full &&
            lastWordCells(prev.text) + firstWordCells(r.text) > width - 4
              ? ''
              : ' '
          out[out.length - 1] += sep + r.text
          continue
        }
      }
      out.push(r.text)
    }
    return out
  }

  const blockLines = (b: Block) => unwrap(b.rows).join('\n')
  const blockProse = (b: Block) => b.rows.map((r) => r.text.trim()).join(' ')

  const rawContext = (): HerdrApprovalContext | null => {
    const text = screenTextTrimmed(region)
    if (!text) return null
    let queue = ''
    if (blocks.length > 0 && blocks[0]!.rows.length > 0) {
      queue = splitPromptQueue(
        blocks[0]!.rows[0]!.text,
        blocks[0]!.rows[0]!.cells,
        width,
      ).queue
    }
    return {
      title: '',
      detail: [],
      notes: [],
      ...(queue ? { queue } : {}),
      ...(clipped ? { clipped: true } : {}),
      raw: text,
    }
  }

  if (blocks.length === 0) return null
  const ctx: HerdrApprovalContext = {
    title: '',
    detail: [],
    notes: [],
    ...(clipped ? { clipped: true } : {}),
  }

  let rest = blocks
  if (!clipped || (!blocks[0]!.quoted && !(boxed && blocks[0]!.indented))) {
    if (blocks[0]!.quoted) return rawContext()
    if (clipped) {
      ctx.detail.push(...unwrap(blocks[0]!.rows))
    } else {
      const split = splitPromptQueue(
        blocks[0]!.rows[0]!.text,
        blocks[0]!.rows[0]!.cells,
        width,
      )
      if (split.queue) {
        ctx.title = split.title
        ctx.queue = split.queue
        if (blocks[0]!.rows.length > 1) {
          ctx.detail.push(...unwrap(blocks[0]!.rows.slice(1)))
        }
      } else {
        const head = unwrap(blocks[0]!.rows)
        ctx.title = head[0] ?? ''
        ctx.detail.push(...head.slice(1))
      }
    }
    rest = blocks.slice(1)
  }

  const cmdBlockIdx = rest.findIndex((b) => b.quoted)
  if (cmdBlockIdx >= 0) {
    ctx.command = blockLines(rest[cmdBlockIdx]!)
    for (const b of rest.slice(0, cmdBlockIdx)) ctx.detail.push(blockProse(b))
    for (const b of rest.slice(cmdBlockIdx + 1)) ctx.notes.push(blockProse(b))
    return ctx
  }
  if (boxed && rest.length > 0 && rest[0]!.indented) {
    if (clipped) {
      ctx.command = blockLines(rest[0]!)
    } else {
      ctx.command = rest[0]!.rows[0]!.text
      for (const r of rest[0]!.rows.slice(1)) ctx.detail.push(r.text)
    }
    for (const b of rest.slice(1)) ctx.notes.push(blockProse(b))
    return ctx
  }
  return rawContext()
}

export function alignBare(s: string): string {
  return s.replace(/\s+/g, '')
}

export function alignFlat(s: string): string {
  return alignBare(s).replace(/[│┃║]/gu, '')
}

export function trimPromptEllipsis(s: string): string {
  if (s.endsWith('…')) return s.slice(0, -1)
  if (s.endsWith('...')) return s.slice(0, -3)
  return s
}

/** Reports whether every whitespace-delimited token of `rawSeen` appears in order in `whole`. */
export function alignCommandMatches(rawSeen: string, whole: string): boolean {
  const tokens = trimPromptEllipsis(rawSeen)
    .split(/\s+/)
    .map(trimPromptEllipsis)
    .filter(Boolean)
  if (tokens.length === 0) return false
  let pos = 0
  for (const tok of tokens) {
    const idx = whole.indexOf(tok, pos)
    if (idx < 0) return false
    pos = idx + tok.length
  }
  return pos > 0
}
