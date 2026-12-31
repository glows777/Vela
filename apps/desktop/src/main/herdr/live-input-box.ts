/**
 * Single source of truth for live CLI input-box and screen-footer boundary detection
 * across Antigravity (`agy`), Claude Code (`claude`), Codex (`codex`), `pi` / `vela`,
 * and Grok Build (`grok`).
 *
 * Shared by both approval screen parsing (`approval-parser.ts`, `approval-prompt-bare.ts`,
 * `approval-live-screen.ts`, `chat-busy.ts`) and prompt delivery guards (`submit-screen.ts`,
 * `submit-composer-extract.ts`, `limit-menu.ts`, `native-queue-agy.ts`).
 */

import {
  allIn,
  hasAgySubagentApprovalRow,
  hintRow,
  isRule,
  NUMBERED_ROW_EXT_RE,
  PAREN_RE,
  PROMPT_HINT_RE,
  QUESTION_HEADER_RE,
  stripFrameLeft,
  trimFrame,
} from './approval-prompt-helpers.ts'
import { prepareScreen } from './screen-state/prepared.ts'

export const MAX_INPUT_BOX_SPAN = 32
const MAX_STACKED_BOTTOM_PANELS = 5
const MAX_FOOTER_ROWS_ABOVE_HINT = 5

export const RULE_ROW_RE = /^\s*[─━]{3,}/
const PI_SPINNER_RULE_RE = /^\s*[─━]{1,2} [⠀-⣿] .*[─━]{3,}$/
export const PI_RULE_ROW_RE = /^\s*(?:[─━]{3,}|[─━]{1,2} [⠀-⣿] .*[─━]{3,}$)/

/**
 * Antigravity (`agy`) bottom work-panel rows below the live `>` input box:
 * subagents, swarms, timed background tasks, Braille/symbol spinners, and overflow lines.
 */
export const AGY_WORK_ROW_RE =
  /^(?:[\u2800-\u28ff●○◉◌•✳✻✽✶✢·⏳](?:\s|\s*\[\d{1,2}:\d{2}(?::\d{2})?\]\s)|[↑↓]\s+\d+\s+more\b)/u

const LIVE_FOOTER_RE =
  /^(?:\? for shortcuts|Press up to edit queued messages|\S.*\s+·\s+(?:none|minimal|extra-low|low|medium|high|xhigh|max)(?:\s+·\s+.*)?$|.*\(shift\+tab to cycle\))/i

const DIALOG_ACTION_HINT_RE =
  /(?:(?:\b(?:enter|return)\b|⏎|↵)\s*(?:to\s+)?(?:select|confirm|continue|submit|choose|toggle|accept)\b|\bspace\s+(?:to\s+)?toggle\b|↑\/↓\s*(?:to\s+)?navigate|↑↓\s*(?:to\s+)?navigate)/i
const STANDALONE_DIALOG_HINT_RE =
  /^(?:↑\/↓\s|↑↓\s|←\/→\s|keyboard:\s|(?:\b(?:enter|return)\b|⏎|↵)\s*(?:to\s+)?(?:select|confirm|continue|submit|choose|toggle|accept)\b|\bspace\s+(?:to\s+)?toggle\b|\besc(?:ape)?\b\s*(?:to\s+)?(?:cancel|go back|back|close|dismiss|exit|skip)\b)/i
const ESC_CLOSE_FOOTER_RE = /\besc(?:ape)?\b\s*(?:to\s+)?close\b/i
const PROMPT_CHECKBOX_HEAD_RE = /^[>❯›]\s*(?:\[[ xX✓✔]\]|[☐☑☒])\s+/u
const CONFIRM_SUFFIX_RE =
  /(?:\[(?:Y\/n|y\/N|y\/n|Y\/N)\]|\((?:Y\/n|y\/N|y\/n|Y\/N)\))\s*[:?]?\s*$/
const CHOICE_CURSOR_GUARD_RE = /^(\s*)(?:[❯›→▶▸]|>)\s+\S/u
const PICKER_CLOSE_HINT_RE = /(?:⎋|\besc)\s+close\b/i
const MODAL_OVERLAY_GUARD_RE =
  /(?:↑\/↓\s*(?:to\s+)?navigate|↑↓\s*(?:to\s+)?navigate|\besc(?:ape)?\s+(?:to\s+)?(?:cancel|close|exit|go back|skip)\b|\b(?:enter|return)\s+(?:to\s+)?(?:confirm|select|submit|accept)\b|\bspace\s+(?:to\s+)?toggle\b|\bswitch\s+model\?|\bselect\s+(?:a\s+)?(?:model|reasoning|an?\s+option)\b|\bsearch\s+models\b|\bfilter\s+models\b|\btype\s+to\s+(?:filter|search)\b)/i
const AGY_PLAN_REVIEW_GUARD_RE =
  /\b(?:plan\s+review|review(?:ing)?\s+(?:the\s+)?(?:implementation\s+)?plan|implementation_plan\.md|plan\s+ready\s+for\s+review)\b/i

const CODEX_PROMPT_ROW_RE = /^\s*›\s?(.*)$/
export const CODEX_PLACEHOLDER_RE =
  /^(?:ask codex\b|explain this codebase|find and fix a bug in @|summarize recent commits|implement \{feature\}|write tests for @|improve documentation in @|use \/skills to\b)/i
const CODEX_MODEL_FOOTER_RE =
  /^[ \t]+[A-Za-z0-9][A-Za-z0-9._:/ -]{0,56}\s*·\s*(?:~(?:\/|\s|$)|\/\S|[A-Za-z]:\\|\d+%(?:\s|$)|context\s+\d+%)/i
const CODEX_STRONG_STATUS_FOOTER_RE =
  /^\s*(?:\?\s+for\s+shortcuts\b|←\s+for\s+agents\b|shift\+tab\b|\bplan\s+mode(?:\s*·.*|\s*)$|tab\s+to\s+queue(?:\s+message)?\b|(?:\d+[hdwm]\s+)?\d+%\s+(?:context\s+)?left\b|context\s+\d+%\s+used\b)/i
const CODEX_AUX_FOOTER_RE = /^\s*(?:[─━]{3,}|⚠\s)/i

const PI_STATUS_FOOTER_RE =
  /^\s*(?:~(?:\/|\s|$)|\/\S|\d+(?:\.\d+)?%\/\d+(?:\.\d+)?[kKmM]\b|↑\d+[kKmM]?\s+↓\d+|.*•\s*(?:off|minimal|low|medium|high|xhigh|max)\s*$)/i

export type CodexComposerRange = {
  /** Index of the `› ...` composer head row. */
  top: number
  /** Exclusive end index of the composer body (first blank/rule/footer row after the draft). */
  bodyEnd: number
  /** First non-empty footer row index below the composer (`-1` if placeholder-only EOF). */
  footerStart: number
  /** Draft text from the `›` head row (after `›`). */
  headText: string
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

function ruleCodepointLength(trimmed: string): number {
  let count = 0
  for (const _ of trimmed) count++
  return count
}

function isLivePromptInputBoxInner(inner: readonly string[]): boolean {
  if (inner.length === 0) return false
  const head = inner[0]!
  if (
    !isPromptRow(head) ||
    NUMBERED_ROW_EXT_RE.test(head) ||
    PROMPT_CHECKBOX_HEAD_RE.test(head) ||
    AGY_WORK_ROW_RE.test(head)
  ) {
    return false
  }
  for (let i = 1; i < inner.length; i++) {
    const cleaned = inner[i]!.replace(PAREN_RE, '')
    if (
      STANDALONE_DIALOG_HINT_RE.test(cleaned) ||
      DIALOG_ACTION_HINT_RE.test(cleaned)
    ) {
      return false
    }
  }
  return true
}

function isAgyWorkPanel(inner: readonly string[]): boolean {
  if (inner.length === 0 || !AGY_WORK_ROW_RE.test(inner[0]!)) return false
  if (inner[0]!.endsWith('?')) return false
  for (let i = 1; i < inner.length; i++) {
    const row = inner[i]!
    if (AGY_WORK_ROW_RE.test(row)) {
      if (row.endsWith('?')) return false
      continue
    }
    const cleaned = row.replace(PAREN_RE, '')
    // Wrapped continuation lines under an active work row must never look like a prompt or dialog.
    if (
      isPromptRow(row) ||
      CHOICE_CURSOR_GUARD_RE.test(row) ||
      NUMBERED_ROW_EXT_RE.test(row) ||
      CONFIRM_SUFFIX_RE.test(row) ||
      DIALOG_ACTION_HINT_RE.test(cleaned) ||
      PROMPT_HINT_RE.test(cleaned)
    ) {
      return false
    }
  }
  return true
}

function hasConsecutiveNumberedPair(inner: readonly string[]): boolean {
  let prevNum = -1
  for (const row of inner) {
    const m = NUMBERED_ROW_EXT_RE.exec(row)
    if (!m) continue
    const num = Number.parseInt(m[3]!, 10)
    if (prevNum >= 1 && num === prevNum + 1) return true
    prevNum = num
  }
  return false
}

/**
 * True when a matching-width rule-framed panel directly above an `esc to close`
 * footer is a read-only / local dynamic panel (`/context`, `/usage`, `/skills`,
 * `/agents`, `/mcp`, `/status`) rather than an approval, Plan Review, or choice
 * dialog. Caller must still verify a live prompt input box sits immediately above `top`.
 */
function isAgyDynamicBottomPanel(
  lines: readonly string[],
  top: number,
  bottom: number,
  inner: readonly string[],
): boolean {
  const topRule = trimFrame(lines[top]!)
  const bottomRule = trimFrame(lines[bottom]!)
  if (!isRule(topRule) || !isRule(bottomRule)) return false
  const topLen = ruleCodepointLength(topRule)
  if (topLen < 10 || topLen !== ruleCodepointLength(bottomRule)) return false
  if (hasConsecutiveNumberedPair(inner)) return false
  let sawQuestion = false
  for (const row of inner) {
    const cleaned = row.replace(PAREN_RE, '')
    if (
      QUESTION_HEADER_RE.test(row) ||
      AGY_PLAN_REVIEW_GUARD_RE.test(row) ||
      CONFIRM_SUFFIX_RE.test(row) ||
      DIALOG_ACTION_HINT_RE.test(cleaned) ||
      PROMPT_HINT_RE.test(cleaned)
    ) {
      return false
    }
    if (row.endsWith('?')) sawQuestion = true
    if (sawQuestion && CHOICE_CURSOR_GUARD_RE.test(row)) return false
  }
  return true
}

function classifyCodexFooterLine(
  row: string,
): 'model' | 'status' | 'aux' | null {
  const trimmed = trimFrame(row)
  if (!trimmed) return null
  const cleaned = trimmed.replace(PAREN_RE, '')
  if (
    PROMPT_HINT_RE.test(cleaned) ||
    DIALOG_ACTION_HINT_RE.test(cleaned) ||
    PICKER_CLOSE_HINT_RE.test(cleaned)
  ) {
    return null
  }
  if (CODEX_MODEL_FOOTER_RE.test(row)) return 'model'
  if (CODEX_STRONG_STATUS_FOOTER_RE.test(row)) return 'status'
  if (CODEX_AUX_FOOTER_RE.test(row)) return 'aux'
  return null
}

function isCodexBodyDisqualifyingRow(row: string, isHead: boolean): boolean {
  const trimmed = trimFrame(row)
  if (!trimmed) return false
  const cleaned = trimmed.replace(PAREN_RE, '')
  if (
    STANDALONE_DIALOG_HINT_RE.test(cleaned) ||
    CONFIRM_SUFFIX_RE.test(trimmed)
  ) {
    return true
  }
  if (!isHead && DIALOG_ACTION_HINT_RE.test(cleaned)) return true
  return false
}

/**
 * Locates Codex CLI's borderless `› ...` live composer at or below `startFrom`,
 * requiring at least one strong Codex model/status footer row underneath (or a bare
 * Codex placeholder at EOF) so Codex choice menus (`› Yes, allow\n  No, cancel\n
 * Enter to confirm`) and non-Codex `› ...` screens above a rule never match.
 */
export function findCodexComposerRange(
  lines: readonly string[],
  startFrom = 0,
): CodexComposerRange | null {
  for (let i = lines.length - 1; i >= startFrom; i--) {
    const first = CODEX_PROMPT_ROW_RE.exec(lines[i]!)
    if (!first || NUMBERED_ROW_EXT_RE.test(lines[i]!.trim())) continue
    if (isCodexBodyDisqualifyingRow(lines[i]!, true)) return null

    // Find the contiguous footer block from the bottom first so user-authored draft
    // continuations (e.g. `  plan mode vs normal mode`) above a blank line stay in body.
    let footerTailStart = lines.length
    let tailStrong = 0
    let sawModelFooter = false
    for (let j = lines.length - 1; j > i; j--) {
      const row = lines[j]!
      if (row.trim() === '') {
        if (tailStrong > 0) break
        footerTailStart = j
        continue
      }
      const cls = classifyCodexFooterLine(row)
      if (!cls) break
      if (cls === 'model') {
        if (sawModelFooter) break
        sawModelFooter = true
        tailStrong++
      } else if (cls === 'status') {
        tailStrong++
      }
      footerTailStart = j
    }

    let bodyEnd = i + 1
    while (
      bodyEnd < footerTailStart &&
      lines[bodyEnd]!.trim() !== '' &&
      !RULE_ROW_RE.test(lines[bodyEnd]!)
    ) {
      if (isCodexBodyDisqualifyingRow(lines[bodyEnd]!, false)) return null
      bodyEnd++
    }
    if (bodyEnd - i > MAX_INPUT_BOX_SPAN) return null

    let validFooter = true
    let strongFooterCount = 0
    let footerStart = -1
    for (let j = bodyEnd; j < lines.length; j++) {
      const row = lines[j]!
      if (row.trim() === '') continue
      const cls = classifyCodexFooterLine(row)
      if (!cls) {
        validFooter = false
        break
      }
      if (footerStart < 0) footerStart = j
      if (cls === 'model' || cls === 'status') strongFooterCount++
    }
    if (!validFooter) return null
    if (strongFooterCount === 0) {
      if (
        tailStrong === 0 &&
        footerStart < 0 &&
        bodyEnd === i + 1 &&
        CODEX_PLACEHOLDER_RE.test(first[1]!.trim())
      ) {
        return {
          top: i,
          bodyEnd,
          footerStart: -1,
          headText: first[1]!,
        }
      }
      return null
    }
    return {
      top: i,
      bodyEnd,
      footerStart,
      headText: first[1]!,
    }
  }
  return null
}

function hasPiRuleBoxedComposerBelow(
  lines: readonly string[],
  afterIdx: number,
): boolean {
  let nonEmptyAfter = 0
  let footerHasHint = false
  let footerHasPiCue = false
  for (let end = lines.length - 1; end > afterIdx + 1; end--) {
    const endRow = lines[end]!
    if (!RULE_ROW_RE.test(endRow)) {
      const cleaned = trimFrame(endRow).replace(PAREN_RE, '')
      if (cleaned) {
        nonEmptyAfter += 1
        if (
          PROMPT_HINT_RE.test(cleaned) ||
          MODAL_OVERLAY_GUARD_RE.test(cleaned) ||
          PICKER_CLOSE_HINT_RE.test(cleaned)
        ) {
          footerHasHint = true
        }
        if (PI_STATUS_FOOTER_RE.test(endRow)) {
          footerHasPiCue = true
        }
      }
      continue
    }
    let start = end - 1
    while (start > afterIdx && !PI_RULE_ROW_RE.test(lines[start]!)) start--
    if (
      start <= afterIdx ||
      end - start < 2 ||
      end - start > MAX_INPUT_BOX_SPAN
    ) {
      continue
    }
    let hasDialogInner = false
    for (let k = start + 1; k < end; k++) {
      const line = stripFrameLeft(lines[k]!)
      const trimmed = trimFrame(lines[k]!)
      if (!trimmed) continue
      const cleaned = trimmed.replace(PAREN_RE, '')
      if (
        CHOICE_CURSOR_GUARD_RE.test(line) ||
        NUMBERED_ROW_EXT_RE.test(trimmed) ||
        AGY_WORK_ROW_RE.test(trimmed) ||
        PROMPT_HINT_RE.test(cleaned) ||
        MODAL_OVERLAY_GUARD_RE.test(cleaned)
      ) {
        hasDialogInner = true
      }
    }
    const hasPiSpinnerBorder = PI_SPINNER_RULE_RE.test(lines[start]!)
    if (
      !hasDialogInner &&
      !footerHasHint &&
      nonEmptyAfter <= 6 &&
      (hasPiSpinnerBorder || footerHasPiCue)
    ) {
      return true
    }
  }
  return false
}

function liveFooterRow(lines: readonly string[]): number {
  for (let i = lines.length - 1; i >= 0; i--) {
    const t = trimFrame(lines[i]!)
    if (!t) continue
    return LIVE_FOOTER_RE.test(t) ? i : -1
  }
  return -1
}

/**
 * True when hint/footer row `h` sits beneath the agent's live input box
 * (including stacked `agy` work panels, wrapped continuation lines, escape-close
 * dynamic panels, Claude 3+ line status footers, and Codex borderless composers).
 */
export function underInputBox(
  lines: readonly string[],
  h: number,
  options?: { allowBorderlessCodex?: boolean },
): boolean {
  if (h < 0 || h >= lines.length) return false
  if (options?.allowBorderlessCodex !== false) {
    const codexBox = findCodexComposerRange(lines, 0)
    if (codexBox && codexBox.bodyEnd <= h) return true
  }

  const ht = trimFrame(lines[h]!)
  const htClean = ht.replace(PAREN_RE, '')
  let hasActionHint = DIALOG_ACTION_HINT_RE.test(htClean)
  const hasEscCloseHint = ESC_CLOSE_FOOTER_RE.test(htClean)
  const rowIsPromptHint = PROMPT_HINT_RE.test(htClean)
  let bottom = -1
  if (isRule(ht)) {
    bottom = h
  } else {
    let seen = 0
    for (let i = h - 1; i >= 0 && seen < MAX_FOOTER_ROWS_ABOVE_HINT; i--) {
      const t = trimFrame(lines[i]!)
      if (!t) continue
      if (isRule(t)) {
        bottom = i
        break
      }
      const cleaned = t.replace(PAREN_RE, '')
      // Never step across real dialog choices or dialog overlays between a footer and a rule above.
      if (
        NUMBERED_ROW_EXT_RE.test(t) ||
        CHOICE_CURSOR_GUARD_RE.test(stripFrameLeft(lines[i]!)) ||
        CONFIRM_SUFFIX_RE.test(t)
      ) {
        return false
      }
      if (DIALOG_ACTION_HINT_RE.test(cleaned)) {
        hasActionHint = true
      } else if (!rowIsPromptHint && PROMPT_HINT_RE.test(cleaned)) {
        return false
      }
      seen++
    }
  }

  for (
    let panels = 0;
    bottom >= 0 && panels < MAX_STACKED_BOTTOM_PANELS;
    panels++
  ) {
    let top = -1
    for (let i = bottom - 1; i >= 0 && bottom - i <= MAX_INPUT_BOX_SPAN; i--) {
      const t = trimFrame(lines[i]!)
      if (isRule(t) || PI_RULE_ROW_RE.test(lines[i]!)) {
        top = i
        break
      }
    }
    if (top < 0) return false
    const inner = lines
      .slice(top + 1, bottom)
      .map(trimFrame)
      .filter(Boolean)
    if (inner.length === 0) return false

    if (isLivePromptInputBoxInner(inner)) {
      if (hasActionHint && (panels > 0 || inner.length > 1)) {
        return false
      }
      return true
    }

    if (!hasActionHint && isAgyWorkPanel(inner)) {
      bottom = top
      continue
    }

    if (
      panels === 0 &&
      !hasActionHint &&
      hasEscCloseHint &&
      isAgyDynamicBottomPanel(lines, top, bottom, inner)
    ) {
      bottom = top
      continue
    }

    return false
  }
  return false
}

/**
 * True when a live agent input box appears strictly below row `end`
 * (covers rule-boxed `agy`/`claude`/`grok`, borderless `codex`, and prefixless `pi`/`vela`).
 */
export function inputBoxBelow(lines: readonly string[], end: number): boolean {
  const trimmed = lines.map(trimFrame)
  for (let i = end + 1; i < trimmed.length; i++) {
    if (!isBoxEdge(trimmed[i]!)) continue
    let j = i + 1
    while (j < trimmed.length && !trimmed[j]) j++
    if (
      j >= trimmed.length ||
      !isPromptRow(trimmed[j]!) ||
      NUMBERED_ROW_EXT_RE.test(trimmed[j]!) ||
      PROMPT_CHECKBOX_HEAD_RE.test(trimmed[j]!)
    ) {
      continue
    }
    for (
      let k = j + 1;
      k < trimmed.length && k - i <= MAX_INPUT_BOX_SPAN;
      k++
    ) {
      if (isBoxEdge(trimmed[k]!)) return true
    }
  }
  if (findCodexComposerRange(lines, end + 1) !== null) return true
  return hasPiRuleBoxedComposerBelow(lines, end)
}

function footerWindowHasActionHint(
  lines: readonly string[],
  afterRow: number,
  hintIdx: number,
): boolean {
  const limit = Math.min(
    lines.length - 1,
    Math.max(hintIdx, afterRow + MAX_FOOTER_ROWS_ABOVE_HINT),
  )
  for (let i = Math.max(0, afterRow + 1); i <= limit; i++) {
    const cleaned = trimFrame(lines[i]!).replace(PAREN_RE, '')
    if (cleaned && DIALOG_ACTION_HINT_RE.test(cleaned)) return true
  }
  return false
}

/**
 * True when candidate choice rows `[first, last]` are actually enclosed inside a
 * live input box (rule-framed `[>❯›]` composer or Codex borderless `› ` composer),
 * so multi-line user drafts inside the composer never parse as bare choice menus.
 */
export function isInsideLiveInputBox(
  lines: readonly string[],
  first: number,
  last: number,
  hintIdx: number,
): boolean {
  if (first < 0 || last < first || last >= lines.length) return false

  const codexBox = findCodexComposerRange(lines, 0)
  if (codexBox && first >= codexBox.top && last < codexBox.bodyEnd) {
    return !footerWindowHasActionHint(lines, codexBox.bodyEnd - 1, hintIdx)
  }

  let top = -1
  for (let i = first - 1; i >= 0 && first - i <= MAX_INPUT_BOX_SPAN; i--) {
    const t = trimFrame(lines[i]!)
    if (!t) continue
    if (isBoxEdge(t)) {
      top = i
      break
    }
    const cleaned = t.replace(PAREN_RE, '')
    if (
      NUMBERED_ROW_EXT_RE.test(t) ||
      STANDALONE_DIALOG_HINT_RE.test(cleaned) ||
      DIALOG_ACTION_HINT_RE.test(cleaned)
    ) {
      return false
    }
  }
  if (top < 0) return false

  let bottom = -1
  for (
    let i = last + 1;
    i < lines.length && i - top <= MAX_INPUT_BOX_SPAN;
    i++
  ) {
    const t = trimFrame(lines[i]!)
    if (!t) continue
    if (isBoxEdge(t)) {
      bottom = i
      break
    }
    const cleaned = t.replace(PAREN_RE, '')
    if (
      NUMBERED_ROW_EXT_RE.test(t) ||
      STANDALONE_DIALOG_HINT_RE.test(cleaned) ||
      DIALOG_ACTION_HINT_RE.test(cleaned)
    ) {
      return false
    }
  }
  if (bottom < 0) return false
  if (footerWindowHasActionHint(lines, bottom, hintIdx)) return false

  const inner = lines
    .slice(top + 1, bottom)
    .map(trimFrame)
    .filter(Boolean)
  return isLivePromptInputBoxInner(inner)
}

/** True when already-prepared `<hc>`-blanked screen lines end with the agent's live input box. */
export function inputBoxShowsLines(
  lines: readonly string[],
  options?: { allowBorderlessCodex?: boolean },
): boolean {
  if (lines.length === 0) return false
  if (hasAgySubagentApprovalRow(lines) >= 0) return false
  const h = hintRow(lines)
  if (h >= 0 && underInputBox(lines, h, options)) return true
  const f = liveFooterRow(lines)
  if (f >= 0 && f !== h && underInputBox(lines, f, options)) return true
  if (options?.allowBorderlessCodex !== false) {
    return findCodexComposerRange(lines, 0) !== null
  }
  return false
}

/** True when the screen ends with the agent's live input box (no modal/dialog replacing it). */
export function inputBoxShows(
  screen: string,
  options?: { allowBorderlessCodex?: boolean },
): boolean {
  if (!screen) return false
  return inputBoxShowsLines(prepareScreen(screen).ownRows, options)
}
