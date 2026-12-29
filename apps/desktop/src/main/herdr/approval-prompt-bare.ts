/**
 * Unnumbered (bare) terminal menu & cycleable-field parser (`pi` select menus,
 * Claude Code auto-mode/trust dialogs, `agy` quota/model/Effort dialogs) plus
 * `isScreenDialog` unreported-dialog gate.
 */

import type {
  HerdrApprovalContext,
  HerdrApprovalKind,
  HerdrApprovalOption,
  HerdrParsedApproval,
} from '../../shared/herdr-interactions.ts'
import { stripAnsi } from './ansi.ts'
import {
  allIn,
  blankHcNotes,
  ESC_RE,
  hasAgySubagentApprovalRow,
  hintRow,
  stripFrameLeft,
  trimFrame,
} from './approval-prompt-helpers.ts'
import {
  inputBoxBelow,
  isInsideLiveInputBox,
  underInputBox,
} from './live-input-box.ts'

const BARE_CURSOR_RE = /^(\s*)([❯›→▶]|>)\s+(\S.*)$/u
const BARE_MARK_RE = /^[✓✔]\s+/u
const BARE_SEARCH_RE = /^[>❯›](?:\s.*)?$/u
const SENTENCE_END_RE = /[.?!:;。？！：；…)）]$/u
const BARE_VALUE_RE = /^(.*?\S)\s{2,}(‹\s*(.+?)\s*›|\S.*)$/u
const LEAD_SPACE_RE = /^\s*/
const AGY_KEYS_RE = /^Keyboard:\s/
const AGY_MODEL_GO_BACK_RE = /^Keyboard:.*\besc\s+Go Back\b/im
const AGY_DIALOG_TITLE_RE = /^Antigravity CLI\s{2,}\S/
const BOX_BORDER_CHARS = '─━═╭╮╰╯├┤┌┐└┘┬┴┼╌┄┈╍▔▁'

function agyDetailPairs(
  labels: readonly string[],
  cur: number,
  hint: string,
): boolean {
  const n = labels.length
  if (
    !AGY_KEYS_RE.test(hint) ||
    n < 4 ||
    n % 2 !== 0 ||
    cur < 0 ||
    cur % 2 !== 0
  ) {
    return false
  }
  for (let k = 0; k < n; k += 2) {
    const a = labels[k]!.trim().split(/\s+/).length
    const b = labels[k + 1]!.trim().split(/\s+/).length
    if (b < 4 || b <= a) return false
  }
  return true
}

function askingRowFirst(above: readonly string[]): string[] {
  if (above.length < 3 || !above[0]!.endsWith(':')) return [...above]
  for (let i = 2; i < above.length; i++) {
    if (above[i - 1] !== '' || !above[i]!.endsWith('?')) continue
    let lead = ''
    for (let k = 0; k < i; k++) {
      if (above[k]) lead = `${lead} ${above[k]}`.trim()
    }
    return [above[i]!, '', lead, ...above.slice(i + 1)]
  }
  return [...above]
}

function sliderLevel(
  line: string,
  raw: readonly string[],
  i: number,
  h: number,
): string {
  let stops = 0
  let at = -1
  for (const ch of line) {
    if (ch === '◉') {
      at = stops
      stops++
    } else if (ch === '●' || ch === '○') {
      stops++
    }
  }
  if (at < 0) return ''
  if (i + 1 < h) {
    const names = trimFrame(raw[i + 1]!)
      .split(/\s+/)
      .filter(Boolean)
    if (names.length === stops) return names[at]!
  }
  return `${at + 1}/${stops}`
}

/**
 * True when the screen ends with an interactive dialog waiting for a key
 * (and NOT the agent's live input box, e.g. `agy` `esc to cancel` under `>`).
 */
export function isScreenDialog(screen: string): boolean {
  const plain = stripAnsi(screen, 'screen')
  const lines = blankHcNotes(plain.split(/\r?\n/))
  if (hasAgySubagentApprovalRow(lines) >= 0) return true
  const h = hintRow(lines)
  return (
    h >= 0 &&
    !underInputBox(lines, h) &&
    !inputBoxBelow(lines, h) &&
    !isInsideLiveInputBox(lines, h, h, h)
  )
}

/**
 * True when `screen` is Antigravity's user-opened `/model` picker (`Keyboard: ... esc Go Back`),
 * which should never surface as an unreported approval prompt (`AgyDialogAsks` parity).
 */
export function isAgyModelGoBackScreen(screen: string): boolean {
  const plain = stripAnsi(screen, 'screen')
  const own = blankHcNotes(plain.split(/\r?\n/)).join('\n')
  return AGY_MODEL_GO_BACK_RE.test(own)
}

export type BarePromptMatch = {
  prompt: HerdrParsedApproval
  firstRow: number
}

/**
 * Parses an unnumbered (cursor-marked) dialog menu or cycleable field list
 * (e.g. Claude auto-mode/trust dialogs, `pi` select menus, `agy` quota/Effort sheets).
 */
export function parseBarePromptAt(
  raw: readonly string[],
  kind: HerdrApprovalKind,
  sanitizedScreen: string,
  fallbackTitle: string,
): BarePromptMatch | null {
  const h = hintRow(raw)
  if (
    h < 0 ||
    underInputBox(raw, h) ||
    inputBoxBelow(raw, h) ||
    isInsideLiveInputBox(raw, h, h, h)
  ) {
    return null
  }

  let cur = -1
  let col = 0
  for (let i = h - 1; i >= 0 && h - i <= 24; i--) {
    const line = stripFrameLeft(raw[i]!)
    const m = BARE_CURSOR_RE.exec(line)
    if (m) {
      cur = i
      let text = m[3]!
      const mark = BARE_MARK_RE.exec(text)
      if (mark) text = text.slice(mark[0].length)
      col = [...line].length - [...text].length
      break
    }
  }
  if (cur < 0) return null

  const isBlank = (i: number) => trimFrame(raw[i]!) === ''
  const rowAt = (
    i: number,
  ): { label: string; marked: boolean; ok: boolean } => {
    const line = stripFrameLeft(raw[i]!).replace(/[ │┃║]+$/u, '')
    let text = ''
    if (i === cur) {
      const m = BARE_CURSOR_RE.exec(line)
      if (!m) return { label: '', marked: false, ok: false }
      text = m[3]!
    } else {
      const lead = [...(LEAD_SPACE_RE.exec(line)?.[0] ?? '')].length
      text = line.trim()
      if (!text) return { label: '', marked: false, ok: false }
      const mark = BARE_MARK_RE.exec(text)
      if (mark && lead + [...mark[0]].length === col) {
        return {
          label: text.slice(mark[0].length).trim(),
          marked: true,
          ok: true,
        }
      }
      if (lead !== col) return { label: '', marked: false, ok: false }
    }
    const mark = BARE_MARK_RE.exec(text)
    if (mark) {
      return {
        label: text.slice(mark[0].length).trim(),
        marked: true,
        ok: true,
      }
    }
    return { label: text.trim(), marked: false, ok: true }
  }

  const isRow = (i: number) => rowAt(i).ok
  const isWrapped = (i: number): boolean => {
    if (col < 2 || i === 0 || isBlank(i) || isBlank(i - 1)) return false
    const t = trimFrame(raw[i]!)
    if (!t || allIn(t, BOX_BORDER_CHARS)) return false
    const lead = [...(LEAD_SPACE_RE.exec(stripFrameLeft(raw[i]!))?.[0] ?? '')]
      .length
    return lead === 0 && !isRow(i)
  }

  let first = cur
  let last = cur
  for (let i = cur - 1; i >= 0; i--) {
    if (isBlank(i)) continue
    if (isWrapped(i)) {
      let j = i - 1
      while (j > 0 && isWrapped(j)) j--
      if (!isRow(j)) break
      i = j
    } else if (!isRow(i)) {
      break
    }
    first = i
  }
  for (let i = cur + 1; i < h; i++) {
    if (isBlank(i)) continue
    if (!isRow(i) && !isWrapped(i)) break
    last = i
  }

  // Wrapped prose above the agent's own input box or a multi-line draft inside
  // a live input box is never a bare choice menu.
  if (inputBoxBelow(raw, last) || isInsideLiveInputBox(raw, first, last, h)) {
    return null
  }

  type BareRow = { i: number; label: string; marked: boolean }
  let rows: BareRow[] = []
  for (let i = first; i <= last; i++) {
    const r = rowAt(i)
    if (r.ok) {
      rows.push({ i, label: r.label, marked: r.marked })
    } else if (isWrapped(i) && rows.length > 0) {
      rows[rows.length - 1]!.label += ` ${trimFrame(raw[i]!)}`
    }
  }

  const details = new Map<number, string>()
  const labels = rows.map((r) => r.label)
  const curIdx = rows.findIndex((r) => r.i === cur)
  if (agyDetailPairs(labels, curIdx, trimFrame(raw[h]!))) {
    const kept: BareRow[] = []
    for (let k = 0; k < rows.length; k += 2) {
      kept.push(rows[k]!)
      details.set(rows[k]!.i, rows[k + 1]!.label)
    }
    rows = kept
  }

  const options: HerdrApprovalOption[] = []
  let cursor = -1
  for (const r of rows) {
    if (!r.label) continue
    const labelWithMark = r.marked ? `${r.label} ✓` : r.label
    const num = String(options.length + 1)
    const selected = r.i === cur
    const detail = details.get(r.i)
    const opt: HerdrApprovalOption = {
      number: num,
      label: labelWithMark,
      keys: selected ? ['enter'] : ['enter'],
      ...(selected ? { selected: true, primary: true } : {}),
      ...(detail ? { detail } : {}),
    }

    const valMatch = BARE_VALUE_RE.exec(labelWithMark)
    if (valMatch) {
      const v = valMatch[2]!.trim()
      if (v.startsWith('(') && v.endsWith(')')) {
        opt.label = `${valMatch[1]!} ${v}`
      } else if (valMatch[3]) {
        opt.label = valMatch[1]!
        opt.value = valMatch[3]
        opt.cycles = true
      } else if (v.startsWith('◂') && v.includes('▸')) {
        const afterSlider = v.slice(v.indexOf('▸') + 1).trim()
        opt.label = valMatch[1]!
        opt.value = afterSlider || sliderLevel(raw[r.i]!, raw, r.i, h)
        opt.cycles = true
        opt.free = true
      } else {
        opt.label = valMatch[1]!
        opt.value = v
      }
    }

    if (selected) cursor = options.length
    options.push(opt)
  }

  if (options.length < 2) return null

  let above: string[] = []
  for (let i = first - 1; i >= 0 && first - i <= 14; i--) {
    const t = trimFrame(raw[i]!)
    if (t && allIn(t, '─━═╭╮╰╯├┤┌┐└┘▔▁')) break
    above.unshift(t)
  }
  while (above.length > 0 && !above[0]) above.shift()
  if (above.length > 1 && AGY_DIALOG_TITLE_RE.test(above[0]!)) {
    above.shift()
  }
  while (above.length > 0 && !above[0]) above.shift()
  while (above.length > 0 && !above.at(-1)) above.pop()
  above = askingRowFirst(above)

  if (above.length > 0 && BARE_SEARCH_RE.test(above.at(-1)!)) {
    above.pop()
    while (above.length > 0 && !above.at(-1)) above.pop()
  }

  let title = fallbackTitle
  let context: HerdrApprovalContext | undefined
  if (above.length > 0) {
    let q = above[0]!
    let k = 1
    while (k < above.length && above[k] && !SENTENCE_END_RE.test(q)) {
      q += ` ${above[k]!}`
      k++
    }
    title = q
    const detail: string[] = []
    let para = ''
    for (const l of above.slice(k)) {
      if (!l) {
        if (para) detail.push(para)
        para = ''
        continue
      }
      para = para ? `${para} ${l}` : l
    }
    if (para) detail.push(para)
    if (detail.length > 0) {
      context = { title: detail[0]!, detail: detail.slice(1), notes: [] }
    }
  }

  const hints = trimFrame(raw[h]!)
  const cancel = ESC_RE.test(hints)

  // Compute cursor-relative keys for backwards-compatible iOS / legacy key dispatch.
  for (let idx = 0; idx < options.length; idx++) {
    if (cursor >= 0) {
      const steps = idx - cursor
      const dir = steps < 0 ? 'up' : 'down'
      const moves = Array.from({ length: Math.abs(steps) }, () => dir)
      options[idx]!.keys = [...moves, 'enter']
    }
  }

  return {
    firstRow: first,
    prompt: {
      kind,
      mode: 'numbered',
      title,
      screen: sanitizedScreen,
      options,
      ...(context ? { context } : {}),
      cursor,
      bare: true,
      cancel,
      ...(hints ? { hints } : {}),
    },
  }
}
