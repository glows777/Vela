/**
 * Shared cross-engine modal, picker, choice-menu, confirmation, credential,
 * folder-trust, and shell-continuation predicates operating on `PreparedScreen`.
 */

import {
  hasAgySubagentApprovalRow,
  hintRow,
  PAREN_RE,
  QUESTION_HEADER_RE,
  SPACE_TOGGLE_RE,
  stripFrameLeft,
  trimFrame,
} from '../approval-prompt-helpers.ts'
import {
  inputBoxBelow,
  isInsideLiveInputBox,
  underInputBox,
} from '../live-input-box.ts'
import type { NonEmptyRow, PreparedScreen } from './prepared.ts'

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
const SHELL_EXTRA_CONFIRM_RE =
  /(?:\[nyae\]\??|\[yes\/no\]|\(yes\/no\))\s*[:?]?$/i
const PASSWORD_PROMPT_RE =
  /(?:^|\s)(?:password|passphrase|enter\s+pin|verification\s+code|\[sudo\])[^:\n]*:\s*$/i
const CONTINUATION_PROMPT_RE =
  /^(?:dquote|bquote|quote|heredoc|pipe|cmdsubst|subsh|cursh|for|while|if|then|else|elif|case|function|braceparam|math|select|repeat|array|cmdor|cmdand)?\s*>$/i

const CHOICE_CURSOR_RE = /^(\s*)(?:[❯›→▶]|>)\s+\S/
const CHOICE_MARK_RE = /^(?:[✓✔☒☑☐]|\[[ xX✓✔]\])\s+/
const EXTRA_CHOICE_HINT_RE = /\b(?:enter|return)\b\s*(?:to\s+)?accept\b/i
const FOLDER_TRUST_RE =
  /(?:do you trust (?:the )?(?:files|contents) (?:in|of) this (?:folder|directory|workspace|project)\b|trust this (?:folder|directory|workspace|project)\??|yes,\s*(?:i\s+)?trust this (?:folder|directory|workspace|project)\b|working with untrusted (?:contents|files)\b)/i
export const CODEX_TURN_RUNS_RE = /\besc to interrupt\b/i

function hasCorePickerCue(nonEmpty: readonly NonEmptyRow[]): boolean {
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

export function isScreenDialogOn(prepared: PreparedScreen): boolean {
  if (prepared.nonEmptyOwn.length === 0) return false
  if (hasAgySubagentApprovalRow(prepared.ownRows) >= 0) return true
  const h = hintRow(prepared.ownRows)
  return (
    h >= 0 &&
    !underInputBox(prepared.ownRows, h) &&
    !inputBoxBelow(prepared.ownRows, h) &&
    !isInsideLiveInputBox(prepared.ownRows, h, h, h)
  )
}

export function isPickerOpenOn(prepared: PreparedScreen): boolean {
  if (prepared.nonEmptyOwn.length === 0) return false
  if (hasCorePickerCue(prepared.nonEmptyOwn)) return true
  for (const row of prepared.nonEmptyOwn.slice(-6)) {
    if (
      MODAL_OVERLAY_RE.test(row.text.replace(PAREN_RE, '')) &&
      !underInputBox(prepared.ownRows, row.index) &&
      !inputBoxBelow(prepared.ownRows, row.index) &&
      !isInsideLiveInputBox(prepared.ownRows, row.index, row.index, -1)
    ) {
      return true
    }
  }
  return false
}

export function isPiDismissiblePickerOn(
  prepared: PreparedScreen,
  pickerOpen: boolean,
  waitsOnPerson: boolean,
): boolean {
  if (!pickerOpen) return false
  if (!waitsOnPerson) return true
  if (hasCorePickerCue(prepared.nonEmptyOwn)) return true
  return prepared.nonEmptyOwn
    .slice(-12)
    .some(
      (row) =>
        EXPLICIT_MODEL_PICKER_RE.test(row.text) &&
        !inputBoxBelow(prepared.ownRows, row.index),
    )
}

export function hasNumberedApprovalOn(prepared: PreparedScreen): boolean {
  const rows = prepared.ownRows
  const bottom = prepared.nonEmptyOwn.slice(-30)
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
      return (
        !inputBoxBelow(rows, bottom[i]!.index) &&
        !isInsideLiveInputBox(
          rows,
          bottom[yesIdx]!.index,
          bottom[i]!.index,
          bottom[i]!.index,
        )
      )
    }
  }
  return false
}

export function hasConfirmPromptOn(
  prepared: PreparedScreen,
  includeShellExtra = false,
): boolean {
  const rows = prepared.ownRows
  const nonEmpty = prepared.nonEmptyOwn
  for (
    let i = nonEmpty.length - 1;
    i >= Math.max(0, nonEmpty.length - 4);
    i--
  ) {
    const trimmed = nonEmpty[i]!.text.trim()
    const matched =
      CONFIRM_SUFFIX_RE.test(trimmed) ||
      (includeShellExtra &&
        i === nonEmpty.length - 1 &&
        SHELL_EXTRA_CONFIRM_RE.test(trimmed))
    if (matched) {
      const idx = nonEmpty[i]!.index
      return (
        !inputBoxBelow(rows, idx) && !isInsideLiveInputBox(rows, idx, idx, idx)
      )
    }
  }
  return false
}

export function hasCredentialPromptOn(prepared: PreparedScreen): boolean {
  const last = prepared.nonEmptyOwn.at(-1)
  if (!last || !PASSWORD_PROMPT_RE.test(last.text.trim())) return false
  return (
    !inputBoxBelow(prepared.ownRows, last.index) &&
    !isInsideLiveInputBox(prepared.ownRows, last.index, last.index, last.index)
  )
}

export function hasShellContinuationPromptOn(
  prepared: PreparedScreen,
): boolean {
  const last = prepared.nonEmptyOwn.at(-1)
  return Boolean(last && CONTINUATION_PROMPT_RE.test(last.text.trim()))
}

export function hasNumberedCursorMenuOn(prepared: PreparedScreen): boolean {
  const rows = prepared.ownRows
  const bottom = prepared.nonEmptyOwn.slice(-20)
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
  const hintIdx = choiceHintRow(rows)
  const hasContextCue = sawCheckbox || sawQuestionHeader || hintIdx >= 0
  if (
    firstNumIdx < 0 ||
    expectedNext < 3 ||
    !(sawCursor || sawCheckbox) ||
    !hasContextCue ||
    bottom.length - 1 - lastNumIdx > 4
  ) {
    return false
  }
  const firstIdx = bottom[firstNumIdx]!.index
  const lastIdx = bottom[lastNumIdx]!.index
  return (
    !inputBoxBelow(rows, lastIdx) &&
    !isInsideLiveInputBox(
      rows,
      firstIdx,
      lastIdx,
      hintIdx >= 0 ? hintIdx : lastIdx,
    )
  )
}

export function hasUnnumberedChoiceOn(prepared: PreparedScreen): boolean {
  const rows = prepared.ownRows
  const hintIdx = choiceHintRow(rows)
  if (
    hintIdx < 0 ||
    underInputBox(rows, hintIdx) ||
    inputBoxBelow(rows, hintIdx) ||
    isInsideLiveInputBox(rows, hintIdx, hintIdx, hintIdx)
  ) {
    return false
  }
  for (let i = hintIdx - 1; i >= 0 && hintIdx - i <= 24; i--) {
    const line = stripFrameLeft(rows[i]!)
    const m = CHOICE_CURSOR_RE.exec(line)
    if (!m) continue
    if (inputBoxBelow(rows, i) || isInsideLiveInputBox(rows, i, i, hintIdx)) {
      return false
    }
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
      if (isContinuationLine(j) && trimFrame(rows[j - 1]!) !== '') continue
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

export function isFolderTrustOn(prepared: PreparedScreen): boolean {
  return prepared.nonEmptyOwn
    .slice(-12)
    .some((row) => FOLDER_TRUST_RE.test(row.text))
}
