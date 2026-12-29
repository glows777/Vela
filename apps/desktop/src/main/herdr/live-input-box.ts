/**
 * Single source of truth for live CLI input-box and screen-footer boundary detection
 * across Antigravity (`agy`), Claude Code (`claude`), Codex (`codex`), `pi` / `vela`,
 * and Grok Build (`grok`).
 *
 * Shared by both approval screen parsing (`approval-parser.ts`, `approval-prompt-bare.ts`,
 * `approval-live-screen.ts`, `chat-busy.ts`) and prompt delivery guards (`submit-screen.ts`,
 * `submit-composer-extract.ts`, `limit-menu.ts`, `native-queue-agy.ts`).
 */

import { stripAnsi } from './ansi.ts'
import {
  allIn,
  blankHcNotes,
  hasAgySubagentApprovalRow,
  hintRow,
  isRule,
  NUMBERED_ROW_EXT_RE,
  PAREN_RE,
  PROMPT_HINT_RE,
  stripFrameLeft,
  trimFrame,
} from './approval-prompt-helpers.ts'

export const MAX_INPUT_BOX_SPAN = 32
const MAX_STACKED_BOTTOM_PANELS = 5
const MAX_FOOTER_ROWS_ABOVE_HINT = 5

export const RULE_ROW_RE = /^\s*[─━]{3,}/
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
const CONFIRM_SUFFIX_RE =
  /(?:\[(?:Y\/n|y\/N|y\/n|Y\/N)\]|\((?:Y\/n|y\/N|y\/n|Y\/N)\))\s*[:?]?\s*$/
const CHOICE_CURSOR_GUARD_RE = /^(\s*)(?:[❯›→▶]|>)\s+\S/u
const PICKER_CLOSE_HINT_RE = /(?:⎋|\besc)\s+close\b/i
const MODAL_OVERLAY_GUARD_RE =
  /(?:↑\/↓\s*(?:to\s+)?navigate|↑↓\s*(?:to\s+)?navigate|\besc(?:ape)?\s+(?:to\s+)?(?:cancel|close|exit|go back|skip)\b|\b(?:enter|return)\s+(?:to\s+)?(?:confirm|select|submit|accept)\b|\bspace\s+(?:to\s+)?toggle\b|\bswitch\s+model\?|\bselect\s+(?:a\s+)?(?:model|reasoning|an?\s+option)\b|\bsearch\s+models\b|\bfilter\s+models\b|\btype\s+to\s+(?:filter|search)\b)/i

const CODEX_PROMPT_ROW_RE = /^\s*›\s?(.*)$/
export const CODEX_PLACEHOLDER_RE =
  /^(?:ask codex\b|explain this codebase|find and fix a bug in @|summarize recent commits|implement \{feature\}|write tests for @|improve documentation in @|use \/skills to\b)/i
const CODEX_MODEL_EFFORT_FOOTER_RE =
  /^\s*[A-Za-z0-9][A-Za-z0-9._:/ -]{0,48}\s+(?:default|none|minimal|low|medium|high|xhigh|max|ultra|persistent)\s*·/i
const CODEX_MODEL_PATH_FOOTER_RE =
  /^\s*(?:gpt|o[134]|codex|claude|gemini)[A-Za-z0-9._:/ -]*\s*·\s*(?:[~/]|\d+%)/i
const CODEX_STATUS_FOOTER_RE =
  /^\s*(?:[─━]{3,}|\?\s+for\s+shortcuts\b|←\s+for\s+agents\b|shift\+tab\b|\bplan\s+mode\b|tab\s+to\s+queue\b|⚠\s|(?:\d+%\s+(?:context\s+)?left|context\s+\d+%\s+used)\b)/i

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
    AGY_WORK_ROW_RE.test(head)
  ) {
    return false
  }
  return !inner.some((row) => PROMPT_HINT_RE.test(row.replace(PAREN_RE, '')))
}

function isAgyWorkPanel(inner: readonly string[]): boolean {
  if (inner.length === 0 || !AGY_WORK_ROW_RE.test(inner[0]!)) return false
  for (let i = 1; i < inner.length; i++) {
    const row = inner[i]!
    if (AGY_WORK_ROW_RE.test(row)) continue
    // Wrapped continuation lines under an active work row must never look like a prompt or dialog.
    if (
      isPromptRow(row) ||
      NUMBERED_ROW_EXT_RE.test(row) ||
      CONFIRM_SUFFIX_RE.test(row) ||
      PROMPT_HINT_RE.test(row.replace(PAREN_RE, ''))
    ) {
      return false
    }
  }
  return true
}

function hasNumberedChoicePair(inner: readonly string[]): boolean {
  let sawFirst = false
  for (const row of inner) {
    const m = NUMBERED_ROW_EXT_RE.exec(row)
    if (!m) continue
    const num = Number.parseInt(m[3]!, 10)
    if (num === 1) sawFirst = true
    else if (sawFirst && num === 2) return true
  }
  return false
}

/**
 * True when a matching-width rule-framed panel below the input box is a read-only
 * or local dynamic panel (`/context`, `/usage`, `/skills`, `/agents`, `/mcp`, `/status`)
 * rather than an actionable approval/confirm dialog. Caller must still verify a live
 * prompt input box sits above `top`.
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
  if (hasNumberedChoicePair(inner)) return false
  for (const row of inner) {
    if (
      CONFIRM_SUFFIX_RE.test(row) ||
      PROMPT_HINT_RE.test(row.replace(PAREN_RE, ''))
    ) {
      return false
    }
  }
  return true
}

/**
 * True when `row` is a genuine Codex CLI status/shortcut footer line (never a
 * dialog option or `Enter to confirm` / `Esc to cancel` prompt hint).
 */
function isCodexFooterLine(row: string): boolean {
  const trimmed = trimFrame(row)
  if (!trimmed) return false
  if (PROMPT_HINT_RE.test(trimmed.replace(PAREN_RE, ''))) return false
  return (
    CODEX_STATUS_FOOTER_RE.test(row) ||
    CODEX_MODEL_EFFORT_FOOTER_RE.test(row) ||
    CODEX_MODEL_PATH_FOOTER_RE.test(row)
  )
}

/**
 * Locates Codex CLI's borderless `› ...` live composer at or below `startFrom`,
 * requiring genuine Codex footer rows underneath (or a bare Codex placeholder at EOF)
 * so Codex choice menus (`› Yes, allow\n  No, cancel\n  Enter to confirm`) never match.
 */
export function findCodexComposerRange(
  lines: readonly string[],
  startFrom = 0,
): CodexComposerRange | null {
  for (let i = lines.length - 1; i >= startFrom; i--) {
    const first = CODEX_PROMPT_ROW_RE.exec(lines[i]!)
    if (!first || NUMBERED_ROW_EXT_RE.test(lines[i]!.trim())) continue
    let bodyEnd = i + 1
    while (
      bodyEnd < lines.length &&
      lines[bodyEnd]!.trim() !== '' &&
      !RULE_ROW_RE.test(lines[bodyEnd]!) &&
      !isCodexFooterLine(lines[bodyEnd]!)
    ) {
      bodyEnd++
    }
    if (bodyEnd - i > MAX_INPUT_BOX_SPAN) return null

    let validFooter = true
    let footerCount = 0
    let footerStart = -1
    for (let j = bodyEnd; j < lines.length; j++) {
      const row = lines[j]!
      if (row.trim() === '') continue
      if (!isCodexFooterLine(row)) {
        validFooter = false
        break
      }
      if (footerStart < 0) footerStart = j
      footerCount++
    }
    if (!validFooter) return null
    if (
      footerCount === 0 &&
      !(bodyEnd === i + 1 && CODEX_PLACEHOLDER_RE.test(first[1]!.trim()))
    ) {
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
      }
      continue
    }
    let start = end - 1
    while (start > afterIdx && !PI_RULE_ROW_RE.test(lines[start]!)) start--
    if (start <= afterIdx || end - start > MAX_INPUT_BOX_SPAN) continue
    let firstTrimmed = ''
    let hasDialogInner = false
    for (let k = start + 1; k < end; k++) {
      const line = stripFrameLeft(lines[k]!)
      const trimmed = trimFrame(lines[k]!)
      if (!trimmed) continue
      if (!firstTrimmed) firstTrimmed = trimmed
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
    if (
      firstTrimmed &&
      isRule(trimFrame(lines[start]!)) &&
      isPromptRow(firstTrimmed) &&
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
 * (including stacked `agy` work/dynamic panels, wrapped continuation lines,
 * Claude 3+ line status footers, and Codex borderless composers).
 */
export function underInputBox(lines: readonly string[], h: number): boolean {
  if (h < 0 || h >= lines.length) return false
  const codexBox = findCodexComposerRange(lines, 0)
  if (codexBox && codexBox.bodyEnd <= h) return true

  const ht = trimFrame(lines[h]!)
  const hasActionHint = DIALOG_ACTION_HINT_RE.test(ht.replace(PAREN_RE, ''))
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
      // Never step across real dialog choices between a hint row and an unrelated rule above.
      if (
        NUMBERED_ROW_EXT_RE.test(t) ||
        CHOICE_CURSOR_GUARD_RE.test(stripFrameLeft(lines[i]!)) ||
        CONFIRM_SUFFIX_RE.test(t)
      ) {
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
      if (panels === 0 && inner.length > 1 && hasActionHint) {
        return false
      }
      return true
    }

    if (isAgyWorkPanel(inner)) {
      bottom = top
      continue
    }

    if (!hasActionHint && isAgyDynamicBottomPanel(lines, top, bottom, inner)) {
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
      NUMBERED_ROW_EXT_RE.test(trimmed[j]!)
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
    return true
  }

  const hintText =
    hintIdx >= 0 && hintIdx < lines.length
      ? trimFrame(lines[hintIdx]!).replace(PAREN_RE, '')
      : ''
  if (hintText && DIALOG_ACTION_HINT_RE.test(hintText)) {
    return false
  }

  let top = -1
  for (let i = first - 1; i >= 0 && first - i <= MAX_INPUT_BOX_SPAN; i--) {
    const t = trimFrame(lines[i]!)
    if (!t) continue
    if (isBoxEdge(t)) top = i
    break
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
    if (
      NUMBERED_ROW_EXT_RE.test(t) ||
      PROMPT_HINT_RE.test(t.replace(PAREN_RE, ''))
    ) {
      return false
    }
  }
  if (bottom < 0) return false

  const inner = lines
    .slice(top + 1, bottom)
    .map(trimFrame)
    .filter(Boolean)
  return isLivePromptInputBoxInner(inner)
}

/** True when the screen ends with the agent's live input box (no modal/dialog replacing it). */
export function inputBoxShows(screen: string): boolean {
  if (!screen) return false
  const plain = stripAnsi(screen, 'screen')
  const lines = blankHcNotes(plain.split(/\r?\n/))
  if (hasAgySubagentApprovalRow(lines) >= 0) return false
  let h = hintRow(lines)
  if (h < 0) h = liveFooterRow(lines)
  if (h >= 0 && underInputBox(lines, h)) return true
  return findCodexComposerRange(lines, 0) !== null
}
