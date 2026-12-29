/**
 * Pure terminal screen inspection for Herdr CLI prompt delivery (`submit-guard.ts`):
 * extracts active CLI composer boxes (`claude`, `codex`, `pi`, `grok`), ignores dimmed
 * placeholders, and detects open approval dialogs, choice prompts, login steps,
 * Codex paused-goal popups, and interactive pickers.
 */

import { normalizeHerdrEngine } from '../../shared/herdr.ts'
import { stripAnsi } from './ansi.ts'
import {
  blankHcNotes,
  hasAgySubagentApprovalRow,
  hintRow,
  inputBoxBelow,
  isRule,
  NUMBERED_ROW_EXT_RE,
  PAREN_RE,
  PROMPT_HINT_RE,
  QUESTION_HEADER_RE,
  SPACE_TOGGLE_RE,
  stripFrameLeft,
  trimFrame,
} from './approval-prompt-helpers.ts'
import {
  type ExtractedComposer,
  extractClaudeBox,
  extractCodexBox,
  extractGrokBox,
  extractPiBoxUnchecked,
  isPlaceholderForEngine,
  matchesComposerHeldText,
  PI_MAX_COMPOSER_SPAN,
  PI_RULE_ROW_RE,
  RULE_ROW_RE,
  type SubmitGuardEngine,
} from './submit-composer-extract.ts'

export { PI_RULE_ROW_RE }

const LIVE_PROMPT_ROW_RE = /^(?:>|❯|›)(?:\s.*)?$/u

const PICKER_CLOSE_HINT_RE = /(?:⎋|\besc)\s+close\b/i
const PICKER_EDGE_RE = /^╰─.*╯$/
const PICKER_KEYS_RE = /^[│\s]*↑\/↓ models\b/
const PICKER_SET_DEFAULT_RE = /\bto\s+set\s+as\s+default\b/i
const PICKER_ACT_HINT_RE = /\bto\s+(?:select|cancel)\b/i
const EXPLICIT_MODEL_PICKER_RE =
  /\b(?:select\s+(?:a\s+)?(?:model|thinking|reasoning)|switch\s+model\?|search\s+models|filter\s+models)\b/i
const MODAL_OVERLAY_RE =
  /(?:↑\/↓\s*(?:to\s+)?navigate|↑↓\s*(?:to\s+)?navigate|\besc(?:ape)?\s+(?:to\s+)?(?:cancel|close|exit|go back|skip)\b|\b(?:enter|return)\s+(?:to\s+)?(?:confirm|select|submit|accept)\b|\bspace\s+(?:to\s+)?toggle\b|\bswitch\s+model\?|\bselect\s+(?:a\s+)?(?:model|reasoning|an?\s+option)\b|\bsearch\s+models\b|\bfilter\s+models\b|\btype\s+to\s+(?:filter|search)\b)/i

const NUMBERED_OPTION_RE =
  /^\s*(?:[│|]\s*)?(?:[❯›>]\s*)?(\d+)\.\s+([^\r\n]*?)\s*(?:│[^\r\n]*)?$/
const NUMBERED_CHOICE_ROW_RE =
  /^\s*(?:[│|]\s*)?([❯›>→▶]\s*)?((?:\[[ xX✓✔]\]|[☐☑☒])\s*)?(\d{1,2})[.)]\s+((?:\[[ xX✓✔]\]|[☐☑☒])\s*)?\S/u
const YES_WORD_RE = /^(?:yes|allow|approve|proceed)\b/i
const NO_WORD_RE = /^(?:no|deny|reject|cancel)\b/i
const CONFIRM_SUFFIX_RE =
  /(?:\[(?:Y\/n|y\/N|y\/n|Y\/N)\]|\((?:Y\/n|y\/N|y\/n|Y\/N)\))\s*[:?]?\s*$/
const CHOICE_CURSOR_RE = /^(\s*)(?:[❯›→▶]|>)\s+\S/
const CHOICE_MARK_RE = /^(?:[✓✔☒☑☐]|\[[ xX✓✔]\])\s+/
const EXTRA_CHOICE_HINT_RE = /\b(?:enter|return)\b\s*(?:to\s+)?accept\b/i
const AGY_WORK_ROW_RE =
  /^(?:[●○◉◌•](?:\s|\[\d{1,2}:\d{2}(?::\d{2})?\]\s)|[↑↓]\s+\d+\s+more\b)/
const AGY_FOOTER_ROW_RE =
  /^(?:\? for shortcuts|Press up to edit queued messages)\b/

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

function collectNonEmptyRows(
  rows: readonly string[],
): Array<{ text: string; index: number }> {
  const out: Array<{ text: string; index: number }> = []
  for (let i = 0; i < rows.length; i++) {
    if (rows[i]!.trim() !== '') out.push({ text: rows[i]!, index: i })
  }
  return out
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
    const upper = findRuleWithinSpanAbove(rows, edge, PI_MAX_COMPOSER_SPAN)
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

function hasRuleBoxedComposerBelow(
  rows: readonly string[],
  afterIdx: number,
): boolean {
  let nonEmptyAfter = 0
  let footerHasHint = false
  for (let end = rows.length - 1; end > afterIdx + 1; end--) {
    const endRow = rows[end]!
    if (!RULE_ROW_RE.test(endRow)) {
      const cleaned = trimFrame(endRow).replace(PAREN_RE, '')
      if (cleaned) {
        nonEmptyAfter += 1
        if (
          PROMPT_HINT_RE.test(cleaned) ||
          MODAL_OVERLAY_RE.test(cleaned) ||
          PICKER_CLOSE_HINT_RE.test(cleaned)
        ) {
          footerHasHint = true
        }
      }
      continue
    }
    let start = end - 1
    while (start > afterIdx && !PI_RULE_ROW_RE.test(rows[start]!)) start--
    if (start <= afterIdx || end - start > PI_MAX_COMPOSER_SPAN) continue
    let firstTrimmed = ''
    let hasDialogInner = false
    for (let k = start + 1; k < end; k++) {
      const line = stripFrameLeft(rows[k]!)
      const trimmed = trimFrame(rows[k]!)
      if (!trimmed) continue
      if (!firstTrimmed) firstTrimmed = trimmed
      const cleaned = trimmed.replace(PAREN_RE, '')
      if (
        CHOICE_CURSOR_RE.test(line) ||
        NUMBERED_ROW_EXT_RE.test(trimmed) ||
        AGY_WORK_ROW_RE.test(trimmed) ||
        PROMPT_HINT_RE.test(cleaned) ||
        MODAL_OVERLAY_RE.test(cleaned)
      ) {
        hasDialogInner = true
      }
    }
    if (
      firstTrimmed &&
      isRule(trimFrame(rows[start]!)) &&
      LIVE_PROMPT_ROW_RE.test(firstTrimmed) &&
      !NUMBERED_ROW_EXT_RE.test(firstTrimmed) &&
      !AGY_WORK_ROW_RE.test(firstTrimmed)
    ) {
      return true
    }
    if (!hasDialogInner && !footerHasHint && nonEmptyAfter <= 6) {
      return true
    }
  }
  return false
}

function hasAnyLiveInputBoxBelow(
  rows: readonly string[],
  afterIdx: number,
): boolean {
  return (
    inputBoxBelow(rows, afterIdx) ||
    extractCodexBox(rows.slice(afterIdx + 1), []) !== null ||
    hasRuleBoxedComposerBelow(rows, afterIdx)
  )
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

function hasCorePickerCue(
  nonEmpty: ReadonlyArray<{ text: string; index: number }>,
): boolean {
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
  return (
    nonEmpty.length >= 2 &&
    PICKER_EDGE_RE.test(nonEmpty.at(-1)!.text.trim()) &&
    PICKER_KEYS_RE.test(nonEmpty.at(-2)!.text)
  )
}

/** True when an interactive model/thinking/command picker overlay is open. */
export function isPickerOpen(screen: string): boolean {
  if (!screen) return false
  const allRows = blankHcNotes(splitCleanRows(screen))
  const nonEmpty = collectNonEmptyRows(allRows)
  if (hasCorePickerCue(nonEmpty)) return true
  for (const row of nonEmpty.slice(-6)) {
    if (
      MODAL_OVERLAY_RE.test(row.text.replace(PAREN_RE, '')) &&
      !isUnderLiveInputBox(allRows, row.index) &&
      !hasAnyLiveInputBoxBelow(allRows, row.index)
    ) {
      return true
    }
  }
  return false
}

/**
 * True when `pi` / `omp` has a left-open model or thinking selector that is safe
 * to auto-dismiss with `Esc` before sending a normal prompt (never true on
 * approval or user-question dialogs).
 */
export function isPiDismissiblePickerOpen(screen: string): boolean {
  if (!isPickerOpen(screen)) return false
  if (!waitsOnPerson(screen)) return true
  const allRows = blankHcNotes(splitCleanRows(screen))
  const nonEmpty = collectNonEmptyRows(allRows)
  if (hasCorePickerCue(nonEmpty)) return true
  return nonEmpty
    .slice(-12)
    .some(
      (row) =>
        EXPLICIT_MODEL_PICKER_RE.test(row.text) &&
        !hasAnyLiveInputBoxBelow(allRows, row.index),
    )
}

function hasNumberedApproval(rows: readonly string[]): boolean {
  const bottom = collectNonEmptyRows(rows).slice(-30)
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
  const nonEmpty = collectNonEmptyRows(rows)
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

function choiceHintRow(rows: readonly string[]): number {
  const h = hintRow(rows)
  if (h >= 0) return h
  let seen = 0
  for (let i = rows.length - 1; i >= 0 && seen < 6; i--) {
    const t = trimFrame(rows[i]!)
    if (!t) continue
    seen++
    const clean = t.replace(PAREN_RE, '')
    if (SPACE_TOGGLE_RE.test(clean) || EXTRA_CHOICE_HINT_RE.test(clean)) {
      return i
    }
  }
  return -1
}

function hasNumberedCursorMenu(rows: readonly string[]): boolean {
  const bottom = collectNonEmptyRows(rows).slice(-20)
  if (bottom.some((r) => CODEX_TURN_RUNS_RE.test(r.text))) return false
  let firstNumIdx = -1
  let lastNumIdx = -1
  let sawCursor = false
  let sawCheckbox = false
  let sawQuestionHeader = false
  let expectedNext = 1
  for (let i = 0; i < bottom.length; i++) {
    if (QUESTION_HEADER_RE.test(trimFrame(bottom[i]!.text))) {
      sawQuestionHeader = true
    }
    const m = NUMBERED_CHOICE_ROW_RE.exec(bottom[i]!.text)
    if (!m) continue
    const num = Number.parseInt(m[3]!, 10)
    if (num === 1) {
      firstNumIdx = i
      lastNumIdx = i
      expectedNext = 2
      sawCursor = Boolean(m[1])
      sawCheckbox = Boolean(m[2] || m[4])
    } else if (firstNumIdx >= 0 && num === expectedNext) {
      lastNumIdx = i
      expectedNext += 1
      if (m[1]) sawCursor = true
      if (m[2] || m[4]) sawCheckbox = true
    }
  }
  const hasContextCue =
    sawCheckbox || sawQuestionHeader || choiceHintRow(rows) >= 0
  if (
    firstNumIdx < 0 ||
    expectedNext < 3 ||
    !(sawCursor || sawCheckbox) ||
    !hasContextCue ||
    bottom.length - 1 - lastNumIdx > 4
  ) {
    return false
  }
  return !hasAnyLiveInputBoxBelow(rows, bottom[lastNumIdx]!.index)
}

function hasUnnumberedChoice(rows: readonly string[]): boolean {
  const hintIdx = choiceHintRow(rows)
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
    const isContinuationLine = (j: number): boolean =>
      !levelWith(j) && ((col >= 2 && leadOf(j) === 0) || leadOf(j) > col)
    for (let j = i + 1; j < hintIdx; j++) {
      if (!trimFrame(rows[j]!)) continue
      if (levelWith(j)) return true
      if (isContinuationLine(j) && trimFrame(rows[j - 1]!) !== '') {
        continue
      }
      break
    }
    for (let j = i - 1; j >= 0; j--) {
      if (!trimFrame(rows[j]!)) continue
      if (levelWith(j)) return true
      if (isContinuationLine(j) && j > 0 && trimFrame(rows[j - 1]!) !== '') {
        continue
      }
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
    hasNumberedCursorMenu(rows) ||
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

function extractPiBox(
  screen: string,
  cleanRows: readonly string[],
  rawRows: readonly string[],
): ExtractedComposer | null {
  if (isScreenBlockedOrModal(screen)) return null
  return extractPiBoxUnchecked(cleanRows, rawRows)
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
  return matchesComposerHeldText(box, text)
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
