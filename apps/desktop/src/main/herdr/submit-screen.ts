/**
 * Pure terminal screen inspection for Herdr CLI prompt delivery (`submit-guard.ts`):
 * extracts active CLI composer boxes (`claude`, `codex`, `pi`, `grok`), ignores dimmed
 * placeholders, and detects open approval dialogs, choice prompts, login steps,
 * Codex paused-goal popups, and interactive pickers.
 */

import { normalizeHerdrEngine } from '../../shared/herdr.ts'
import { PLAIN_MARK } from '../../shared/herdr-plain-prompt.ts'
import { stripAnsi } from './ansi.ts'
import {
  blankHcNotes,
  hasAgySubagentApprovalRow,
  hintRow,
  inputBoxBelow,
  isRule,
  NUMBERED_ROW_EXT_RE,
  stripFrameLeft,
  trimFrame,
} from './approval-prompt-helpers.ts'

type SubmitGuardEngine = 'claude' | 'codex' | 'pi' | 'grok'

const PI_MAX_COMPOSER_SPAN = 16

const PASTED_CONTENT_TAG_RE = /<\/?pasted_content[^>]*>/g
const PASTED_PLACEHOLDER_RE =
  /\[(?:Image #\d+|Pasted (?:text #\d+|Content(?: \d+ chars)?))/i
const PI_PASTED_PLACEHOLDER_RE = /\[paste #\d+(?: (?:\+\d+ lines|\d+ chars))?\]/
const RULE_ROW_RE = /^\s*[─━]{3,}/
export const PI_RULE_ROW_RE = /^\s*(?:[─━]{3,}|[─━]{1,2} [⠀-⣿] .*[─━]{3,}$)/
const LIVE_PROMPT_ROW_RE = /^(?:>|❯|›)(?:\s.*)?$/u
const CLAUDE_PROMPT_ROW_RE = /^\s*❯\s?(.*)$/
const CODEX_PROMPT_ROW_RE = /^\s*›\s?(.*)$/
const GROK_TOP_RE = /^\s*╭─/
const GROK_SIDE_RE = /^\s*│/
const GROK_BOTTOM_RE = /^\s*╰─/
const GROK_LEFT_RE = /^\s*│ ?/
const GROK_RIGHT_RE = /\s*│$/
const GROK_FIRST_RE = /^❯\s?(.*)$/

const CLAUDE_PLACEHOLDER_RE =
  /^(?:try\s+["'“]|press up to edit queued messages|ask anything\.\.\.|type a message\.\.\.)/i
const CODEX_PLACEHOLDER_RE =
  /^(?:ask codex\b|explain this codebase|find and fix a bug in @|summarize recent commits|implement \{feature\}|write tests for @|improve documentation in @|use \/skills to\b)/i
const PI_PLACEHOLDER_RE = /^(?:type a message|ask anything)/i
const GROK_PLACEHOLDER_RE = /^(?:ask anything|type a message)/i

const PICKER_CLOSE_HINT_RE = /(?:⎋|\besc)\s+close\b/i
const PICKER_EDGE_RE = /^╰─.*╯$/
const PICKER_KEYS_RE = /^[│\s]*↑\/↓ models\b/
const PICKER_SET_DEFAULT_RE = /\bto\s+set\s+as\s+default\b/i
const PICKER_ACT_HINT_RE = /\bto\s+(?:select|cancel)\b/i
const MODAL_OVERLAY_RE =
  /(?:↑\/↓\s*(?:to\s+)?navigate|↑↓\s*(?:to\s+)?navigate|\besc\s+to\s+(?:cancel|close|exit|go back|skip)\b|\benter\s+to\s+(?:confirm|select|submit|accept)\b|\bspace\s+to\s+toggle\b|\bswitch\s+model\?|\bselect\s+(?:a\s+)?(?:model|reasoning|an?\s+option)\b|\bsearch\s+models\b|\bfilter\s+models\b|\btype\s+to\s+(?:filter|search)\b)/i

const NUMBERED_OPTION_RE =
  /^\s*(?:[│|]\s*)?(?:[❯›>]\s*)?(\d+)\.\s+([^\r\n]*?)\s*(?:│[^\r\n]*)?$/
const YES_WORD_RE = /^(?:yes|allow|approve|proceed)\b/i
const NO_WORD_RE = /^(?:no|deny|reject|cancel)\b/i
const CONFIRM_SUFFIX_RE =
  /(?:\[(?:Y\/n|y\/N|y\/n|Y\/N)\]|\((?:Y\/n|y\/N|y\/n|Y\/N)\))\s*[:?]?\s*$/
const CHOICE_CURSOR_RE = /^(\s*)(?:[❯›→▶]|>)\s+\S/
const CHOICE_MARK_RE = /^[✓✔]\s+/
const AGY_WORK_ROW_RE =
  /^(?:[●○◉◌•](?:\s|\[\d{1,2}:\d{2}(?::\d{2})?\]\s)|[↑↓]\s+\d+\s+more\b)/
const AGY_FOOTER_ROW_RE =
  /^(?:\? for shortcuts|Press up to edit queued messages)\b/
const CODEX_FOOTER_LINE_RE =
  /^(?:\s|[─━]{3,}|\?\s+for\s+shortcuts|shift\+tab\b|\bplan\s+mode\b|[A-Za-z0-9._:/-]+\s+(?:none|minimal|low|medium|high|xhigh|max|ultra|persistent)\s*·)/i

const CLAUDE_SIGNIN_MENU_RE = /^[ \t]*select login method:[ \t]*$/i
const CLAUDE_SIGNIN_CODE_RE = /^[ \t]*paste code here if prompted\b/i
const CLAUDE_PRESS_ENTER_RE =
  /^[ \t]*(?:login successful\.\s+)?press (?:enter|return) to continue(?:…|\.{3})?[ \t]*$/i

const GOAL_PROMPT_TITLE_RE = /\bResume paused goal\?[ \t]*$/
const GOAL_PROMPT_RESUME_RE =
  /^[ \t]*(?:([❯›>])[ \t]*)?1[.)][ \t]+Resume goal\b/
const GOAL_PROMPT_LEAVE_RE =
  /^[ \t]*(?:([❯›>])[ \t]*)?2[.)][ \t]+Leave paused\b/
const CODEX_TURN_RUNS_RE = /\besc to interrupt\b/i

// biome-ignore lint/suspicious/noControlCharactersInRegex: inspect SGR dim attributes on raw ANSI composer lines
const SGR_DIM_RE = /\x1b\[(?:[0-9;]*;)?(?:2|90|38;[25];)/
// biome-ignore lint/suspicious/noControlCharactersInRegex: split raw ANSI stream around SGR sequences
const SGR_SEQ_RE = /\x1b\[([0-9;]*)m/g

export function toSubmitGuardEngine(
  raw: string | null | undefined,
): SubmitGuardEngine | null {
  const norm = normalizeHerdrEngine(raw)
  if (!norm) return null
  if (norm === 'claude' || norm === 'codex' || norm === 'grok') return norm
  if (norm === 'pi' || norm === 'omp') return 'pi'
  return null
}

function splitCleanRows(screen: string): string[] {
  return stripAnsi(screen, 'screen')
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
}

function splitRawRows(screen: string): string[] {
  return screen.split(/\r?\n/).map((line) => line.trimEnd())
}

function findBottomRuleForHint(rows: readonly string[], h: number): number {
  if (trimFrame(rows[h]!).startsWith('───')) return h
  const nonEmptyAbove = rows
    .slice(0, h)
    .map((line, idx) => ({ trimmed: trimFrame(line), idx }))
    .filter((entry) => entry.trimmed.length > 0)
    .slice(-3)
    .reverse()
  return nonEmptyAbove.find((entry) => isRule(entry.trimmed))?.idx ?? -1
}

function findRuleWithinSpanAbove(
  rows: readonly string[],
  belowIdx: number,
  maxSpan: number,
): number {
  const floor = Math.max(0, belowIdx - maxSpan)
  for (let idx = belowIdx - 1; idx >= floor; idx--) {
    if (isRule(trimFrame(rows[idx]!))) return idx
  }
  return -1
}

/**
 * True when hint row `h` sits immediately beneath a live boxed input box
 * (including `agy 1.6.4`'s subagent/swarm work rows between the box and footer).
 */
function isUnderLiveInputBox(rows: readonly string[], h: number): boolean {
  let edge = findBottomRuleForHint(rows, h)
  for (let depth = 0; edge >= 0 && depth < 3; depth++) {
    const upper = findRuleWithinSpanAbove(rows, edge, 10)
    if (upper < 0) return false
    const inner = rows
      .slice(upper + 1, edge)
      .map(trimFrame)
      .filter(Boolean)
    if (inner.length === 0) return false
    if (inner.every((row) => AGY_WORK_ROW_RE.test(row))) {
      edge = upper
      continue
    }
    const head = inner[0]!
    return (
      !AGY_WORK_ROW_RE.test(head) &&
      !NUMBERED_ROW_EXT_RE.test(head) &&
      LIVE_PROMPT_ROW_RE.test(head)
    )
  }
  return false
}

function hasCodexComposerBelow(
  rows: readonly string[],
  afterIdx: number,
): boolean {
  for (let i = rows.length - 1; i > afterIdx; i--) {
    const line = rows[i]!
    if (!CODEX_PROMPT_ROW_RE.test(line)) continue
    if (NUMBERED_ROW_EXT_RE.test(line.trim())) continue
    let end = i + 1
    while (
      end < rows.length &&
      rows[end] !== '' &&
      !RULE_ROW_RE.test(rows[end]!)
    ) {
      end++
    }
    let validFooter = true
    for (let j = end; j < rows.length; j++) {
      const row = rows[j]!
      if (row !== '' && !CODEX_FOOTER_LINE_RE.test(row)) {
        validFooter = false
        break
      }
    }
    if (validFooter) return true
  }
  return false
}

function hasAnyLiveInputBoxBelow(
  rows: readonly string[],
  afterIdx: number,
): boolean {
  return inputBoxBelow(rows, afterIdx) || hasCodexComposerBelow(rows, afterIdx)
}

/**
 * True when `agy`'s live input box is visible at the bottom of the screen
 * (with no `┃` subagent approval bar and no modal/trust dialog replacing the box).
 */
export function isAgyInputBoxShows(screen: string): boolean {
  if (!screen) return false
  const rows = blankHcNotes(splitCleanRows(screen))
  if (hasAgySubagentApprovalRow(rows) >= 0) return false
  let h = hintRow(rows)
  if (h < 0) {
    for (let i = rows.length - 1; i >= 0; i--) {
      const t = trimFrame(rows[i]!)
      if (!t) continue
      h = AGY_FOOTER_ROW_RE.test(t) ? i : -1
      break
    }
  }
  return h >= 0 && isUnderLiveInputBox(rows, h)
}

function applyDimCodes(rawParams: string, current: boolean): boolean {
  if (!rawParams) return false
  const codes = rawParams.split(';').map(Number)
  let dim = current
  for (let i = 0; i < codes.length; i++) {
    const code = codes[i]!
    if (code === 0 || code === 22 || code === 39) dim = false
    else if (code === 2 || code === 90) dim = true
    else if ((code >= 30 && code <= 37) || (code >= 91 && code <= 97)) {
      dim = false
    } else if (
      code === 38 &&
      codes[i + 1] === 5 &&
      codes[i + 2] !== undefined
    ) {
      const idx = codes[i + 2]!
      dim = idx === 8 || (idx >= 238 && idx <= 250)
      i += 2
    } else if (
      code === 38 &&
      codes[i + 1] === 2 &&
      codes[i + 4] !== undefined
    ) {
      const r = codes[i + 2]!
      const g = codes[i + 3]!
      const b = codes[i + 4]!
      dim =
        Math.abs(r - g) <= 10 && Math.abs(g - b) <= 10 && r >= 80 && r <= 185
      i += 4
    }
  }
  return dim
}

function isDimmedRawLine(rawLine: string | undefined, glyph?: string): boolean {
  if (!rawLine || !SGR_DIM_RE.test(rawLine)) return false
  const startIdx = glyph ? rawLine.indexOf(glyph) : -1
  const slice =
    startIdx >= 0 ? rawLine.slice(startIdx + glyph!.length) : rawLine
  let dim = false
  if (startIdx >= 0) {
    SGR_SEQ_RE.lastIndex = 0
    const prefix = rawLine.slice(0, startIdx + glyph!.length)
    for (let m = SGR_SEQ_RE.exec(prefix); m; m = SGR_SEQ_RE.exec(prefix)) {
      dim = applyDimCodes(m[1] ?? '', dim)
    }
  }
  let sawVisible = false
  let lastIdx = 0
  SGR_SEQ_RE.lastIndex = 0
  for (let m = SGR_SEQ_RE.exec(slice); m; m = SGR_SEQ_RE.exec(slice)) {
    const chunk = stripAnsi(slice.slice(lastIdx, m.index), 'screen').trim()
    if (chunk) {
      sawVisible = true
      if (!dim) return false
    }
    dim = applyDimCodes(m[1] ?? '', dim)
    lastIdx = m.index + m[0].length
  }
  const tail = stripAnsi(slice.slice(lastIdx), 'screen').trim()
  if (tail) {
    sawVisible = true
    if (!dim) return false
  }
  return sawVisible
}

/** True when an interactive model/thinking/command picker overlay is open. */
export function isPickerOpen(screen: string): boolean {
  if (!screen) return false
  const allRows = blankHcNotes(splitCleanRows(screen))
  const nonEmpty: Array<{ text: string; index: number }> = []
  for (let i = 0; i < allRows.length; i++) {
    if (allRows[i]!.trim() !== '') {
      nonEmpty.push({ text: allRows[i]!, index: i })
    }
  }
  if (nonEmpty.length === 0) return false
  for (const row of nonEmpty.slice(-3)) {
    if (PICKER_CLOSE_HINT_RE.test(row.text)) return true
  }
  for (const row of nonEmpty.slice(-6)) {
    if (
      PICKER_SET_DEFAULT_RE.test(row.text) &&
      PICKER_ACT_HINT_RE.test(row.text)
    ) {
      return true
    }
  }
  if (
    nonEmpty.length >= 2 &&
    PICKER_EDGE_RE.test(nonEmpty.at(-1)!.text.trim()) &&
    PICKER_KEYS_RE.test(nonEmpty.at(-2)!.text)
  ) {
    return true
  }
  for (const row of nonEmpty.slice(-6)) {
    if (
      MODAL_OVERLAY_RE.test(row.text) &&
      !isUnderLiveInputBox(allRows, row.index) &&
      !hasAnyLiveInputBoxBelow(allRows, row.index)
    ) {
      return true
    }
  }
  return false
}

function hasNumberedApproval(rows: readonly string[]): boolean {
  const nonEmpty: Array<{ text: string; index: number }> = []
  for (let i = 0; i < rows.length; i++) {
    if (rows[i]!.trim() !== '') nonEmpty.push({ text: rows[i]!, index: i })
  }
  const bottom = nonEmpty.slice(-30)
  let yesIdx = -1
  for (let i = 0; i < bottom.length; i++) {
    const m = NUMBERED_OPTION_RE.exec(bottom[i]!.text)
    if (m && m[1] === '1' && YES_WORD_RE.test(m[2]!)) {
      yesIdx = i
      break
    }
  }
  if (yesIdx < 0) return false
  for (let i = yesIdx + 1; i < bottom.length; i++) {
    const m = NUMBERED_OPTION_RE.exec(bottom[i]!.text)
    if (m && NO_WORD_RE.test(m[2]!)) {
      return !hasAnyLiveInputBoxBelow(rows, bottom[i]!.index)
    }
  }
  return false
}

function hasConfirmPrompt(rows: readonly string[]): boolean {
  const nonEmpty: Array<{ text: string; index: number }> = []
  for (let i = 0; i < rows.length; i++) {
    if (rows[i]!.trim() !== '') nonEmpty.push({ text: rows[i]!, index: i })
  }
  for (
    let i = nonEmpty.length - 1;
    i >= Math.max(0, nonEmpty.length - 4);
    i--
  ) {
    if (CONFIRM_SUFFIX_RE.test(nonEmpty[i]!.text.trim())) {
      return !hasAnyLiveInputBoxBelow(rows, nonEmpty[i]!.index)
    }
  }
  return false
}

function hasUnnumberedChoice(rows: readonly string[]): boolean {
  const hintIdx = hintRow(rows)
  if (
    hintIdx < 0 ||
    isUnderLiveInputBox(rows, hintIdx) ||
    hasAnyLiveInputBoxBelow(rows, hintIdx)
  ) {
    return false
  }
  for (let i = hintIdx - 1; i >= 0 && hintIdx - i <= 24; i--) {
    const line = stripFrameLeft(rows[i]!)
    const m = CHOICE_CURSOR_RE.exec(line)
    if (!m) continue
    if (hasAnyLiveInputBoxBelow(rows, i)) return false
    const prefix = m[0]!.slice(0, -1)
    let col = prefix.length
    const mark = CHOICE_MARK_RE.exec(line.slice(prefix.length))
    if (mark) col += mark[0]!.length
    const leadOf = (j: number): number => {
      const stripped = stripFrameLeft(rows[j]!)
      return stripped.length - stripped.trimStart().length
    }
    const levelWith = (j: number): boolean => {
      const stripped = stripFrameLeft(rows[j]!).replace(/[\s│┃║]+$/, '')
      if (!stripped.trim()) return false
      const lead = stripped.length - stripped.trimStart().length
      if (lead === col) return true
      const rest = stripped.slice(lead)
      const siblingMark = CHOICE_MARK_RE.exec(rest)
      return siblingMark !== null && lead + siblingMark[0]!.length === col
    }
    const isWrappedChoiceLine = (j: number): boolean =>
      col >= 2 && leadOf(j) === 0 && !levelWith(j)
    for (let j = i + 1; j < hintIdx; j++) {
      if (!trimFrame(rows[j]!)) continue
      if (levelWith(j)) return true
      if (isWrappedChoiceLine(j) && trimFrame(rows[j - 1]!) !== '') {
        continue
      }
      break
    }
    for (let j = i - 1; j >= 0; j--) {
      if (!trimFrame(rows[j]!)) continue
      if (levelWith(j)) return true
      break
    }
    return false
  }
  return false
}

function hasClaudeSigningIn(rows: readonly string[]): boolean {
  let seen = 0
  for (let i = rows.length - 1; i >= 0 && seen < 10; i--) {
    const row = rows[i]!
    if (!row.trim()) continue
    seen++
    if (CLAUDE_PRESS_ENTER_RE.test(row) && seen === 1) {
      return true
    }
    if (CLAUDE_SIGNIN_MENU_RE.test(row) || CLAUDE_SIGNIN_CODE_RE.test(row)) {
      return !hasAnyLiveInputBoxBelow(rows, i)
    }
  }
  return false
}

/** True when Claude Code's terminal is on a sign-in step that a GUI prompt would clobber. */
export function isClaudeSigningIn(screen: string): boolean {
  if (!screen) return false
  return hasClaudeSigningIn(blankHcNotes(splitCleanRows(screen)))
}

/**
 * True when Codex's `"Resume paused goal?"` popup sits over or above its composer
 * while no turn is actively running (`esc to interrupt`).
 */
export function isCodexGoalPromptOpen(screen: string): boolean {
  if (!screen) return false
  const rows = blankHcNotes(splitCleanRows(screen))
  for (let i = rows.length - 1; i >= 0; i--) {
    const leave = GOAL_PROMPT_LEAVE_RE.exec(rows[i]!)
    if (!leave) continue
    for (let j = i - 1; j >= Math.max(0, i - 4); j--) {
      const resume = GOAL_PROMPT_RESUME_RE.exec(rows[j]!)
      if (!resume) continue
      if (Boolean(resume[1]) === Boolean(leave[1])) return false
      for (let k = j - 1; k >= Math.max(0, j - 16); k--) {
        if (GOAL_PROMPT_TITLE_RE.test(rows[k]!)) {
          return !CODEX_TURN_RUNS_RE.test(rows.slice(i).join('\n'))
        }
      }
      return false
    }
    return false
  }
  return false
}

/** True when the bottom of the screen shows an active approval, choice, confirmation, or login dialog. */
export function waitsOnPerson(screen: string): boolean {
  if (!screen) return false
  const rows = blankHcNotes(splitCleanRows(screen))
  return (
    hasAgySubagentApprovalRow(rows) >= 0 ||
    hasNumberedApproval(rows) ||
    hasConfirmPrompt(rows) ||
    hasUnnumberedChoice(rows) ||
    hasClaudeSigningIn(rows)
  )
}

/** True when the screen shows an open approval dialog, confirmation, login step, Codex goal popup, or interactive picker. */
export function isScreenBlockedOrModal(screen: string): boolean {
  return (
    waitsOnPerson(screen) ||
    isPickerOpen(screen) ||
    isCodexGoalPromptOpen(screen)
  )
}

type ExtractedComposer = {
  engine: SubmitGuardEngine
  text: string
  dimmed: boolean
}

function extractClaudeBox(
  cleanRows: readonly string[],
  rawRows: readonly string[],
): ExtractedComposer | null {
  for (let end = cleanRows.length - 1; end > 0; end--) {
    if (!RULE_ROW_RE.test(cleanRows[end]!)) continue
    let start = end - 1
    while (start >= 0 && !RULE_ROW_RE.test(cleanRows[start]!)) start--
    if (start < 0) return null
    const box = cleanRows.slice(start + 1, end)
    const first = box.length > 0 ? CLAUDE_PROMPT_ROW_RE.exec(box[0]!) : null
    if (!first) {
      end = start + 1
      continue
    }
    const parts = [first[1]!, ...box.slice(1).map((line) => line.trim())]
    const text = parts.join('\n').trim()
    const dimmed =
      text !== '' &&
      isDimmedRawLine(rawRows[start + 1], '❯') &&
      box
        .slice(1)
        .every(
          (line, idx) =>
            !line.trim() || isDimmedRawLine(rawRows[start + 2 + idx]),
        )
    return { engine: 'claude', text, dimmed }
  }
  return null
}

function extractCodexBox(
  cleanRows: readonly string[],
  rawRows: readonly string[],
): ExtractedComposer | null {
  for (let i = cleanRows.length - 1; i >= 0; i--) {
    const first = CODEX_PROMPT_ROW_RE.exec(cleanRows[i]!)
    if (!first || NUMBERED_ROW_EXT_RE.test(cleanRows[i]!.trim())) continue
    let end = i + 1
    while (
      end < cleanRows.length &&
      cleanRows[end] !== '' &&
      !RULE_ROW_RE.test(cleanRows[end]!)
    ) {
      end++
    }
    let validFooter = true
    for (let j = end; j < cleanRows.length; j++) {
      const row = cleanRows[j]!
      if (row !== '' && !CODEX_FOOTER_LINE_RE.test(row)) {
        validFooter = false
        break
      }
    }
    if (!validFooter) return null
    const parts = [
      first[1]!,
      ...cleanRows.slice(i + 1, end).map((line) => line.trim()),
    ]
    const text = parts.join('\n').trim()
    const dimmed =
      text !== '' &&
      isDimmedRawLine(rawRows[i], '›') &&
      cleanRows
        .slice(i + 1, end)
        .every(
          (line, idx) => !line.trim() || isDimmedRawLine(rawRows[i + 1 + idx]),
        )
    return { engine: 'codex', text, dimmed }
  }
  return null
}

function extractGrokBox(
  cleanRows: readonly string[],
  rawRows: readonly string[],
): ExtractedComposer | null {
  for (let end = cleanRows.length - 1; end > 0; end--) {
    if (!GROK_BOTTOM_RE.test(cleanRows[end]!)) continue
    let start = end - 1
    while (start >= 0 && GROK_SIDE_RE.test(cleanRows[start]!)) start--
    if (start < 0 || !GROK_TOP_RE.test(cleanRows[start]!)) return null
    const inner = cleanRows
      .slice(start + 1, end)
      .map((line) => line.replace(GROK_LEFT_RE, '').replace(GROK_RIGHT_RE, ''))
    const first = inner.length > 0 ? GROK_FIRST_RE.exec(inner[0]!) : null
    if (!first) return null
    const parts = [first[1]!, ...inner.slice(1).map((line) => line.trim())]
    const text = parts.join('\n').trim()
    const dimmed =
      text !== '' &&
      isDimmedRawLine(rawRows[start + 1], '❯') &&
      inner
        .slice(1)
        .every(
          (line, idx) =>
            !line.trim() || isDimmedRawLine(rawRows[start + 2 + idx]),
        )
    return { engine: 'grok', text, dimmed }
  }
  return null
}

function extractPiBox(
  screen: string,
  cleanRows: readonly string[],
  rawRows: readonly string[],
): ExtractedComposer | null {
  if (isScreenBlockedOrModal(screen)) return null
  for (let end = cleanRows.length - 1; end > 0; end--) {
    if (!PI_RULE_ROW_RE.test(cleanRows[end]!)) continue
    let start = end - 1
    while (start >= 0 && !PI_RULE_ROW_RE.test(cleanRows[start]!)) start--
    if (start < 0 || end - start > PI_MAX_COMPOSER_SPAN) return null
    const box = cleanRows.slice(start + 1, end)
    const text = box
      .map((line) => line.trim())
      .join('\n')
      .trim()
    const dimmed =
      text !== '' &&
      box.every(
        (line, idx) =>
          !line.trim() || isDimmedRawLine(rawRows[start + 1 + idx]),
      )
    return { engine: 'pi', text, dimmed }
  }
  return null
}

/** Extracts text inside Claude Code's `❯` composer box, or `null` if absent. */
export function extractClaudeComposer(screen: string): string | null {
  return (
    extractClaudeBox(splitCleanRows(screen), splitRawRows(screen))?.text ?? null
  )
}

/** Extracts text inside Codex CLI's `›` composer box, or `null` if absent. */
export function extractCodexComposer(screen: string): string | null {
  return (
    extractCodexBox(splitCleanRows(screen), splitRawRows(screen))?.text ?? null
  )
}

/** Extracts text inside Grok Build's rounded `❯` composer box, or `null` if absent. */
export function extractGrokComposer(screen: string): string | null {
  return (
    extractGrokBox(splitCleanRows(screen), splitRawRows(screen))?.text ?? null
  )
}

/** Extracts text inside `pi`'s boxed editor composer, or `null` if absent or blocked. */
export function extractPiComposer(screen: string): string | null {
  return (
    extractPiBox(screen, splitCleanRows(screen), splitRawRows(screen))?.text ??
    null
  )
}

function isPlaceholderForEngine(
  text: string,
  engine: SubmitGuardEngine,
): boolean {
  const trimmed = text.trim()
  if (!trimmed) return true
  switch (engine) {
    case 'claude':
      return CLAUDE_PLACEHOLDER_RE.test(trimmed)
    case 'codex':
      return CODEX_PLACEHOLDER_RE.test(trimmed)
    case 'pi':
      return (
        trimmed === '>' ||
        trimmed === '❯' ||
        trimmed === '›' ||
        PI_PLACEHOLDER_RE.test(trimmed)
      )
    case 'grok':
      return GROK_PLACEHOLDER_RE.test(trimmed)
  }
}

function extractComposerForEngine(
  screen: string,
  engine?: string | null,
): ExtractedComposer | null {
  const cleanRows = splitCleanRows(screen)
  const rawRows = splitRawRows(screen)
  const known = toSubmitGuardEngine(engine)
  if (known === 'claude') return extractClaudeBox(cleanRows, rawRows)
  if (known === 'codex') return extractCodexBox(cleanRows, rawRows)
  if (known === 'grok') return extractGrokBox(cleanRows, rawRows)
  if (known === 'pi') return extractPiBox(screen, cleanRows, rawRows)
  return (
    extractClaudeBox(cleanRows, rawRows) ??
    extractCodexBox(cleanRows, rawRows) ??
    extractGrokBox(cleanRows, rawRows) ??
    extractPiBox(screen, cleanRows, rawRows)
  )
}

function compactForSubmitMatch(text: string): string {
  return text
    .replace(PASTED_CONTENT_TAG_RE, '')
    .replaceAll(PLAIN_MARK, '')
    .replace(/\s+/g, '')
}

/**
 * Reports whether the CLI composer box still holds `text` (or a `[Image #N]` / `[Pasted Content]` /
 * `[paste #N]` placeholder), returning `false` when the box is empty, dimmed, or behind a modal/approval dialog.
 */
export function composerHolds(
  screen: string,
  text: string,
  engine?: string | null,
): boolean {
  if (!screen || !text.trim() || isScreenBlockedOrModal(screen)) return false
  const box = extractComposerForEngine(screen, engine)
  if (!box?.text || box.dimmed) return false
  if (isPlaceholderForEngine(box.text, box.engine)) return false
  if (
    box.engine === 'pi'
      ? PI_PASTED_PLACEHOLDER_RE.test(box.text)
      : PASTED_PLACEHOLDER_RE.test(box.text)
  ) {
    return true
  }
  const held = compactForSubmitMatch(box.text)
  const sent = compactForSubmitMatch(text)
  if (!held || !sent) return false
  const head = sent.slice(0, 40)
  return (
    held.includes(head) ||
    (held.length >= Math.min(sent.length, 12) && sent.includes(held))
  )
}

/**
 * Returns non-placeholder user-typed CLI draft text sitting in the agent's input box,
 * or `""` when empty, dimmed placeholder, unsupported engine, or a modal/dialog is open.
 */
export function composerDraft(
  agent: string | null | undefined,
  screen: string,
): string {
  const engine = toSubmitGuardEngine(agent)
  if (!engine || !screen || isScreenBlockedOrModal(screen)) return ''
  const box = extractComposerForEngine(screen, engine)
  if (!box?.text || box.dimmed) return ''
  if (isPlaceholderForEngine(box.text, engine)) return ''
  return box.text
}
