/**
 * Unified live CLI input-box geometry, footer boundaries, and composer draft/
 * placeholder extraction across `agy`, `claude`, `codex`, `pi`/`vela`, and `grok`,
 * operating natively on `PreparedScreen`.
 */

import { PLAIN_MARK } from '../../shared/herdr-plain-prompt.ts'
import {
  AGY_WORK_ROW_RE,
  CODEX_PLACEHOLDER_RE,
  CONFIRM_SUFFIX_RE,
  codepointLength,
  DIALOG_ACTION_HINT_RE,
  getOrComputePrepared,
  isBoxEdge,
  isPromptRow,
  isRawLineDimmed,
  isRule,
  MODAL_OVERLAY_RE,
  NUMBERED_ROW_EXT_RE,
  PAREN_RE,
  PI_RULE_ROW_RE,
  PI_SPINNER_RULE_RE,
  PICKER_CLOSE_HINT_RE,
  PROMPT_HINT_RE,
  type PreparedScreen,
  preparedForOwnRows,
  prepareScreen,
  QUESTION_HEADER_RE,
  RULE_ROW_RE,
  STANDALONE_DIALOG_HINT_RE,
  stripFrameLeft,
  trimFrame,
} from './screen-state/prepared.ts'

export { PI_RULE_ROW_RE }

const MAX_SPAN = 32

export type SubmitGuardEngine = 'claude' | 'codex' | 'pi' | 'grok'
export type ExtractedComposer = {
  engine: SubmitGuardEngine
  text: string
  dimmed: boolean
}
type CodexRange = {
  top: number
  bodyEnd: number
  footerStart: number
  headText: string
}
type ScreenInput = PreparedScreen | readonly string[]

const LIVE_FOOTER_RE =
  /^(?:\? for shortcuts|Press up to edit queued messages|\S.*\s+·\s+(?:none|minimal|extra-low|low|medium|high|xhigh|max)(?:\s+·\s+.*)?$|.*\(shift\+tab to cycle\))/i
const ESC_CLOSE_RE = /\besc(?:ape)?\b\s*(?:to\s+)?close\b/i
const PROMPT_CHECKBOX_RE = /^[>❯›]\s*(?:\[[ xX✓✔]\]|[☐☑☒])\s+/u
const CHOICE_GUARD_RE = /^(\s*)(?:[❯›→▶▸]|>)\s+\S/u
const AGY_PLAN_RE =
  /\b(?:plan\s+review|review(?:ing)?\s+(?:the\s+)?(?:implementation\s+)?plan|implementation_plan\.md|plan\s+ready\s+for\s+review)\b/i
const CODEX_PROMPT_RE = /^\s*›\s?(.*)$/
const CODEX_MODEL_FOOTER_RE =
  /^[ \t]+[A-Za-z0-9][A-Za-z0-9._:/ -]{0,56}\s*·\s*(?:~(?:\/|\s|$)|\/\S|[A-Za-z]:\\|\d+%(?:\s|$)|context\s+\d+%)/i
const CODEX_STATUS_FOOTER_RE =
  /^\s*(?:\?\s+for\s+shortcuts\b|←\s+for\s+agents\b|shift\+tab\b|\bplan\s+mode(?:\s*·.*|\s*)$|tab\s+to\s+queue(?:\s+message)?\b|(?:\d+[hdwm]\s+)?\d+%\s+(?:context\s+)?left\b|context\s+\d+%\s+used\b)/i
const CODEX_AUX_FOOTER_RE = /^\s*(?:[─━]{3,}|⚠\s)/i
const PI_STATUS_FOOTER_RE =
  /^\s*(?:~(?:\/|\s|$)|\/\S|\d+(?:\.\d+)?%\/\d+(?:\.\d+)?[kKmM]\b|↑\d+[kKmM]?\s+↓\d+|.*•\s*(?:off|minimal|low|medium|high|xhigh|max)\s*$)/i
const CLAUDE_PROMPT_RE = /^\s*❯\s?(.*)$/
const GROK_TOP_RE = /^\s*╭─/
const GROK_SIDE_RE = /^\s*│/
const GROK_BOTTOM_RE = /^\s*╰─/
const GROK_STRIP_RE = /^\s*│ ?|\s*│$/g
const GROK_FIRST_RE = /^❯\s?(.*)$/
const PASTED_TAG_RE = /<\/?pasted_content[^>]*>/g
const PASTED_PH_RE =
  /\[(?:Image #\d+|Pasted (?:text #\d+|Content(?: \d+ chars)?))/i
const PI_PASTED_PH_RE = /\[paste #\d+(?: (?:\+\d+ lines|\d+ chars))?\]/
const PLACEHOLDERS: Readonly<Record<SubmitGuardEngine, RegExp>> = {
  claude:
    /^(?:try\s+["'“]|press up to edit queued messages|ask anything\.\.\.|type a message\.\.\.)/i,
  codex: CODEX_PLACEHOLDER_RE,
  pi: /^(?:type a message|ask anything|[>❯›]$)/i,
  grok: /^(?:ask anything|type a message)/i,
}

const toPrepared = (input: ScreenInput): PreparedScreen =>
  Array.isArray(input)
    ? (preparedForOwnRows(input) ?? prepareScreen(input.join('\n')))
    : (input as PreparedScreen)

const stripParens = (s: string) => s.replace(PAREN_RE, '')
const hasDialogCue = (row: string) => {
  const c = stripParens(row)
  return (
    CONFIRM_SUFFIX_RE.test(row) ||
    DIALOG_ACTION_HINT_RE.test(c) ||
    PROMPT_HINT_RE.test(c)
  )
}

function isLivePromptInner(inner: readonly string[]): boolean {
  const head = inner[0]
  return Boolean(
    head &&
      isPromptRow(head) &&
      !NUMBERED_ROW_EXT_RE.test(head) &&
      !PROMPT_CHECKBOX_RE.test(head) &&
      !AGY_WORK_ROW_RE.test(head) &&
      !inner.slice(1).some((r) => {
        const c = stripParens(r)
        return (
          STANDALONE_DIALOG_HINT_RE.test(c) || DIALOG_ACTION_HINT_RE.test(c)
        )
      }),
  )
}

function isAgyWorkPanel(inner: readonly string[]): boolean {
  if (!inner[0] || !AGY_WORK_ROW_RE.test(inner[0]) || inner[0].endsWith('?'))
    return false
  return inner
    .slice(1)
    .every((row) =>
      AGY_WORK_ROW_RE.test(row)
        ? !row.endsWith('?')
        : !isPromptRow(row) &&
          !CHOICE_GUARD_RE.test(row) &&
          !NUMBERED_ROW_EXT_RE.test(row) &&
          !hasDialogCue(row),
    )
}

function isAgyDynamicPanel(
  framed: readonly string[],
  top: number,
  bottom: number,
  inner: readonly string[],
): boolean {
  const len = codepointLength(framed[top]!)
  if (
    !isRule(framed[top]!) ||
    !isRule(framed[bottom]!) ||
    len < 10 ||
    len !== codepointLength(framed[bottom]!)
  )
    return false
  let prevNum = -1
  let sawQ = false
  for (const row of inner) {
    const m = NUMBERED_ROW_EXT_RE.exec(row)
    if (m) {
      const n = Number(m[3])
      if (prevNum >= 1 && n === prevNum + 1) return false
      prevNum = n
    }
    if (
      QUESTION_HEADER_RE.test(row) ||
      AGY_PLAN_RE.test(row) ||
      hasDialogCue(row)
    )
      return false
    if (row.endsWith('?')) sawQ = true
    if (sawQ && CHOICE_GUARD_RE.test(row)) return false
  }
  return true
}

function codexFooterKind(row: string, framedRow: string) {
  if (!framedRow) return null
  const c = stripParens(framedRow)
  if (
    PROMPT_HINT_RE.test(c) ||
    DIALOG_ACTION_HINT_RE.test(c) ||
    PICKER_CLOSE_HINT_RE.test(c)
  )
    return null
  return CODEX_MODEL_FOOTER_RE.test(row)
    ? ('model' as const)
    : CODEX_STATUS_FOOTER_RE.test(row)
      ? ('status' as const)
      : CODEX_AUX_FOOTER_RE.test(row)
        ? ('aux' as const)
        : null
}

const isCodexBadRow = (t: string, isHead: boolean) => {
  if (!t) return false
  const c = stripParens(t)
  return (
    STANDALONE_DIALOG_HINT_RE.test(c) ||
    CONFIRM_SUFFIX_RE.test(t) ||
    (!isHead && DIALOG_ACTION_HINT_RE.test(c))
  )
}

function findCodexRangeRaw(
  lines: readonly string[],
  framed: readonly string[],
): CodexRange | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    const first = CODEX_PROMPT_RE.exec(lines[i]!)
    if (!first || NUMBERED_ROW_EXT_RE.test(lines[i]!.trim())) continue
    if (isCodexBadRow(framed[i]!, true)) return null

    let tailStart = lines.length
    let strong = 0
    let footerStart = -1
    let sawModel = false
    for (let j = lines.length - 1; j > i; j--) {
      if (!lines[j]!.trim()) {
        if (strong > 0) break
        tailStart = j
        continue
      }
      const cls = codexFooterKind(lines[j]!, framed[j]!)
      if (!cls || (cls === 'model' && sawModel)) break
      if (cls === 'model') sawModel = true
      if (cls !== 'aux') strong++
      footerStart = tailStart = j
    }

    let bodyEnd = i + 1
    while (
      bodyEnd < tailStart &&
      lines[bodyEnd]!.trim() !== '' &&
      !RULE_ROW_RE.test(lines[bodyEnd]!)
    ) {
      if (isCodexBadRow(framed[bodyEnd]!, false)) return null
      bodyEnd++
    }
    if (bodyEnd - i > MAX_SPAN) return null

    for (let j = bodyEnd; j < tailStart; j++) {
      if (!lines[j]!.trim()) continue
      const cls = codexFooterKind(lines[j]!, framed[j]!)
      if (!cls) return null
      if (footerStart < 0 || j < footerStart) footerStart = j
      if (cls !== 'aux') strong++
    }
    if (strong > 0) return { top: i, bodyEnd, footerStart, headText: first[1]! }
    return footerStart < 0 &&
      bodyEnd === i + 1 &&
      CODEX_PLACEHOLDER_RE.test(first[1]!.trim())
      ? { top: i, bodyEnd, footerStart: -1, headText: first[1]! }
      : null
  }
  return null
}

export const findCodexComposerOn = (p: PreparedScreen): CodexRange | null =>
  getOrComputePrepared(p, 'codexComposer', (s) =>
    findCodexRangeRaw(s.ownRows, s.framedOwnRows),
  )

function hasPiRuleBoxBelow(p: PreparedScreen, afterIdx: number): boolean {
  const { ownRows: lines, framedOwnRows: framed } = p
  let nonEmpty = 0
  let hasHint = false
  let hasPiCue = false
  for (let end = lines.length - 1; end > afterIdx + 1; end--) {
    if (!RULE_ROW_RE.test(lines[end]!)) {
      const c = stripParens(framed[end]!)
      if (c) {
        nonEmpty++
        hasHint ||=
          PROMPT_HINT_RE.test(c) ||
          MODAL_OVERLAY_RE.test(c) ||
          PICKER_CLOSE_HINT_RE.test(c)
        hasPiCue ||= PI_STATUS_FOOTER_RE.test(lines[end]!)
      }
      continue
    }
    let start = end - 1
    while (start > afterIdx && !PI_RULE_ROW_RE.test(lines[start]!)) start--
    if (
      start <= afterIdx ||
      end - start < 2 ||
      end - start > MAX_SPAN ||
      hasHint ||
      nonEmpty > 6 ||
      !(PI_SPINNER_RULE_RE.test(lines[start]!) || hasPiCue)
    )
      continue
    const dialogInner = lines.slice(start + 1, end).some((raw, idx) => {
      const t = framed[start + 1 + idx]!
      if (!t) return false
      const c = stripParens(t)
      return (
        CHOICE_GUARD_RE.test(stripFrameLeft(raw)) ||
        NUMBERED_ROW_EXT_RE.test(t) ||
        AGY_WORK_ROW_RE.test(t) ||
        PROMPT_HINT_RE.test(c) ||
        MODAL_OVERLAY_RE.test(c)
      )
    })
    if (!dialogInner) return true
  }
  return false
}

export function underInputBox(
  input: ScreenInput,
  h: number,
  options?: { allowBorderlessCodex?: boolean },
): boolean {
  const p = toPrepared(input)
  const { ownRows: lines, framedOwnRows: framed } = p
  if (h < 0 || h >= lines.length) return false
  if (options?.allowBorderlessCodex !== false) {
    const box = findCodexComposerOn(p)
    if (box && box.bodyEnd <= h) return true
  }

  const htClean = stripParens(framed[h]!)
  let hasAction = DIALOG_ACTION_HINT_RE.test(htClean)
  const hasEscClose = ESC_CLOSE_RE.test(htClean)
  const isHintRow = PROMPT_HINT_RE.test(htClean)
  let bottom = isRule(framed[h]!) ? h : -1

  if (bottom < 0) {
    for (let i = h - 1, seen = 0; i >= 0 && seen < 5; i--) {
      const t = framed[i]!
      if (!t) continue
      if (isRule(t)) {
        bottom = i
        break
      }
      const c = stripParens(t)
      if (
        NUMBERED_ROW_EXT_RE.test(t) ||
        CHOICE_GUARD_RE.test(stripFrameLeft(lines[i]!)) ||
        CONFIRM_SUFFIX_RE.test(t)
      )
        return false
      if (DIALOG_ACTION_HINT_RE.test(c)) hasAction = true
      else if (!isHintRow && PROMPT_HINT_RE.test(c)) return false
      seen++
    }
  }

  for (let panels = 0; bottom >= 0 && panels < 5; panels++) {
    let top = -1
    for (let i = bottom - 1; i >= 0 && bottom - i <= MAX_SPAN; i--) {
      if (isRule(framed[i]!) || PI_RULE_ROW_RE.test(lines[i]!)) {
        top = i
        break
      }
    }
    if (top < 0) return false
    const inner = framed.slice(top + 1, bottom).filter(Boolean)
    if (inner.length === 0) return false
    if (isLivePromptInner(inner))
      return !(hasAction && (panels > 0 || inner.length > 1))
    if (
      !hasAction &&
      (isAgyWorkPanel(inner) ||
        (panels === 0 &&
          hasEscClose &&
          isAgyDynamicPanel(framed, top, bottom, inner)))
    ) {
      bottom = top
      continue
    }
    return false
  }
  return false
}

export function inputBoxBelow(input: ScreenInput, end: number): boolean {
  const p = toPrepared(input)
  const { framedOwnRows: framed } = p
  for (let i = end + 1; i < framed.length; i++) {
    if (!isBoxEdge(framed[i]!)) continue
    let j = i + 1
    while (j < framed.length && !framed[j]) j++
    if (
      j >= framed.length ||
      !isPromptRow(framed[j]!) ||
      NUMBERED_ROW_EXT_RE.test(framed[j]!) ||
      PROMPT_CHECKBOX_RE.test(framed[j]!)
    )
      continue
    for (let k = j + 1; k < framed.length && k - i <= MAX_SPAN; k++)
      if (isBoxEdge(framed[k]!)) return true
  }
  const codex = findCodexComposerOn(p)
  return Boolean(codex && codex.top > end) || hasPiRuleBoxBelow(p, end)
}

const footerHasAction = (
  framed: readonly string[],
  afterRow: number,
  hintIdx: number,
) =>
  framed
    .slice(Math.max(0, afterRow + 1), Math.max(hintIdx, afterRow + 5) + 1)
    .some((r) => r && DIALOG_ACTION_HINT_RE.test(stripParens(r)))

export function isInsideLiveInputBox(
  input: ScreenInput,
  first: number,
  last: number,
  hintIdx: number,
): boolean {
  const p = toPrepared(input)
  const { ownRows: lines, framedOwnRows: framed } = p
  if (first < 0 || last < first || last >= lines.length) return false
  const box = findCodexComposerOn(p)
  if (box && first >= box.top && last < box.bodyEnd)
    return !footerHasAction(framed, box.bodyEnd - 1, hintIdx)

  const scan = (from: number, dir: -1 | 1, limit: number): number => {
    for (
      let i = from;
      i >= 0 && i < lines.length && Math.abs(i - from) < limit;
      i += dir
    ) {
      const t = framed[i]!
      if (!t) continue
      if (isBoxEdge(t)) return i
      const c = stripParens(t)
      if (
        NUMBERED_ROW_EXT_RE.test(t) ||
        STANDALONE_DIALOG_HINT_RE.test(c) ||
        DIALOG_ACTION_HINT_RE.test(c)
      )
        return -1
    }
    return -1
  }
  const top = scan(first - 1, -1, MAX_SPAN)
  if (top < 0) return false
  const bottom = scan(last + 1, 1, MAX_SPAN - (last - top))
  return (
    bottom >= 0 &&
    !footerHasAction(framed, bottom, hintIdx) &&
    isLivePromptInner(framed.slice(top + 1, bottom).filter(Boolean))
  )
}

export function isRowInsidePiRuleBoxOn(
  p: PreparedScreen,
  rowIndex: number,
): boolean {
  const rows = p.ownRows
  if (rowIndex <= 0 || rowIndex >= rows.length - 1) return false
  let top = -1
  for (let i = rowIndex - 1; i >= 0 && rowIndex - i <= MAX_SPAN; i--) {
    if (PI_RULE_ROW_RE.test(rows[i]!)) {
      top = i
      break
    }
  }
  if (top < 0) return false
  for (let i = rowIndex + 1; i < rows.length && i - top <= MAX_SPAN; i++)
    if (RULE_ROW_RE.test(rows[i]!))
      return rows.slice(i + 1).filter((r) => r.trim()).length <= 6
  return false
}

export function inputBoxShowsLines(
  input: ScreenInput,
  options?: { allowBorderlessCodex?: boolean },
): boolean {
  const p = toPrepared(input)
  const allow = options?.allowBorderlessCodex !== false
  return getOrComputePrepared(p, allow ? 'boxShows:c' : 'boxShows:b', () => {
    if (p.ownRows.length === 0 || p.agySubagentRowIndex >= 0) return false
    if (p.hintRowIndex >= 0 && underInputBox(p, p.hintRowIndex, options))
      return true
    for (let i = p.framedOwnRows.length - 1; i >= 0; i--) {
      if (!p.framedOwnRows[i]) continue
      if (
        LIVE_FOOTER_RE.test(p.framedOwnRows[i]!) &&
        i !== p.hintRowIndex &&
        underInputBox(p, i, options)
      )
        return true
      break
    }
    return allow && findCodexComposerOn(p) !== null
  })
}

const isDimAfter = (rawLine: string | undefined, glyph?: string) => {
  if (!rawLine?.includes('\x1b')) return false
  const idx = glyph ? rawLine.indexOf(glyph) : -1
  return isRawLineDimmed(rawLine, idx >= 0 ? idx + glyph!.length : 0)
}

function buildExtracted(
  engine: SubmitGuardEngine,
  head: string,
  tail: readonly string[],
  rawRows: readonly string[],
  headIdx: number,
  glyph?: string,
): ExtractedComposer {
  const text = [head, ...tail.map((l) => l.trim())].join('\n').trim()
  const allDim = (ls: readonly string[], idx: number) =>
    ls.every((l, i) => !l.trim() || isDimAfter(rawRows[idx + i]))
  const dimmed =
    text !== '' &&
    (glyph !== undefined
      ? isDimAfter(rawRows[headIdx], glyph) && allDim(tail, headIdx + 1)
      : allDim([head, ...tail], headIdx))
  return { engine, text, dimmed }
}

function scanRuleBox(
  rows: readonly string[],
  bottomRe: RegExp,
  topRe: RegExp,
  sideRe?: RegExp,
  maxSpan?: number,
): [number, number] | null {
  for (let end = rows.length - 1; end > 0; end--) {
    if (!bottomRe.test(rows[end]!)) continue
    let start = end - 1
    while (
      start >= 0 &&
      (sideRe ? sideRe.test(rows[start]!) : !topRe.test(rows[start]!))
    )
      start--
    if (
      start < 0 ||
      (sideRe && !topRe.test(rows[start]!)) ||
      (maxSpan && end - start > maxSpan)
    )
      return null
    return [start, end]
  }
  return null
}

export function extractClaudeBox(
  cleanRows: readonly string[],
  rawRows: readonly string[],
): ExtractedComposer | null {
  for (let end = cleanRows.length - 1; end > 0; end--) {
    if (!RULE_ROW_RE.test(cleanRows[end]!)) continue
    let start = end - 1
    while (start >= 0 && !RULE_ROW_RE.test(cleanRows[start]!)) start--
    if (start < 0) return null
    const first = cleanRows[start + 1]
      ? CLAUDE_PROMPT_RE.exec(cleanRows[start + 1]!)
      : null
    if (first)
      return buildExtracted(
        'claude',
        first[1]!,
        cleanRows.slice(start + 2, end),
        rawRows,
        start + 1,
        '❯',
      )
    end = start + 1
  }
  return null
}

export function extractCodexBox(p: PreparedScreen): ExtractedComposer | null {
  const range =
    p.cleanRows === p.ownRows
      ? findCodexComposerOn(p)
      : findCodexRangeRaw(p.cleanRows, p.cleanRows.map(trimFrame))
  return range
    ? buildExtracted(
        'codex',
        range.headText,
        p.cleanRows.slice(range.top + 1, range.bodyEnd),
        p.rawRows,
        range.top,
        '›',
      )
    : null
}

export function extractGrokBox(
  cleanRows: readonly string[],
  rawRows: readonly string[],
): ExtractedComposer | null {
  const span = scanRuleBox(cleanRows, GROK_BOTTOM_RE, GROK_TOP_RE, GROK_SIDE_RE)
  if (!span) return null
  const inner = cleanRows
    .slice(span[0] + 1, span[1])
    .map((l) => l.replace(GROK_STRIP_RE, ''))
  const first = inner[0] ? GROK_FIRST_RE.exec(inner[0]) : null
  return first
    ? buildExtracted(
        'grok',
        first[1]!,
        inner.slice(1),
        rawRows,
        span[0] + 1,
        '❯',
      )
    : null
}

export function extractPiBoxUnchecked(
  cleanRows: readonly string[],
  rawRows: readonly string[],
): ExtractedComposer | null {
  const span = scanRuleBox(
    cleanRows,
    PI_RULE_ROW_RE,
    PI_RULE_ROW_RE,
    undefined,
    MAX_SPAN,
  )
  if (!span) return null
  const box = cleanRows.slice(span[0] + 1, span[1])
  return buildExtracted('pi', box[0] ?? '', box.slice(1), rawRows, span[0] + 1)
}

export const isPlaceholderForEngine = (
  text: string,
  engine: SubmitGuardEngine,
) => !text.trim() || PLACEHOLDERS[engine].test(text.trim())

export function matchesComposerHeldText(
  box: ExtractedComposer,
  sentText: string,
): boolean {
  if ((box.engine === 'pi' ? PI_PASTED_PH_RE : PASTED_PH_RE).test(box.text))
    return true
  const compact = (v: string) =>
    v.replace(PASTED_TAG_RE, '').replaceAll(PLAIN_MARK, '').replace(/\s+/g, '')
  const [held, sent] = [compact(box.text), compact(sentText)]
  return Boolean(
    held &&
      sent &&
      (held.includes(sent.slice(0, 40)) ||
        (held.length >= Math.min(sent.length, 12) && sent.includes(held))),
  )
}
