import {
  isFreeTextPlaceholderLabel,
  rowOfApprovalOption,
  terminalCellWidth,
} from '../../shared/herdr-approval-scroll.ts'
import type {
  HerdrApprovalContext,
  HerdrApprovalKind,
  HerdrApprovalOption,
  HerdrApprovalSubmit,
  HerdrParsedApproval,
} from '../../shared/herdr-interactions.ts'
import { createTranslator, SUPPORTED_LOCALES } from '../../shared/i18n/index.ts'
import { getMainTranslator } from '../i18n.ts'
import { stripAnsi } from './ansi.ts'
import { parseBarePromptAt } from './approval-prompt-bare.ts'
import {
  AGY_RULE_ONLY_RE,
  allIn,
  blankHcNotes,
  dividerColumn,
  ESC_RE,
  extractPromptContext,
  hasAgySubagentApprovalRow,
  hintRow,
  isRule,
  NUMBERED_ROW_EXT_RE,
  PAREN_RE,
  PROMPT_HINT_RE,
  panelColumn,
  prefixColumns,
  QUESTION_HEADER_RE,
  SPACE_TOGGLE_RE,
  trimFrame,
} from './approval-prompt-helpers.ts'
import {
  inputBoxBelow,
  isInsideLiveInputBox,
  PI_RULE_ROW_RE,
  underInputBox,
} from './live-input-box.ts'
import { normalizeEngine, sanitizeText } from './parsers/normalize.ts'
import type { ParsedApproval, ParsedApprovalOption } from './parsers/types.ts'
import { inspectTerminalScreen } from './screen-state/index.ts'

const DIVIDER_RE = /^[\s─━═\-_*·]+$/
const CURSOR_MARKERS = new Set(['❯', '›', '>', '▸'])
const PROMPT_MORE_RE = /^… \+(\d+) \S+$/u
const PROMPT_CLOSING_RE =
  /^([❯›>]\s*)?(?:\d{1,3}[.)]\s+)?(Submit|Next)(\s{3,}.*)?$/u
const PROMPT_BOX_RE = /^(?:\[([ xX✓✔☒])\]|(☐|☑))\s+/u
const CONFIRM_RE =
  /^(.*?)\s*(?:\[(Y\/n|y\/N|y\/n|Y\/N)\]|\((Y\/n|y\/N|y\/n|Y\/N)\))\s*[:?]?\s*$/
const HINT_OR_FOOTER_RE =
  /^(?:↑\/↓\s|esc\s+to\s+(?:cancel|close|skip|go back)|enter\s+to\s+(?:confirm|select|submit)|press\s+(?:enter|esc|a key)|ctrl\+[a-z]\b|shift\+tab\b|use\s+(?:arrow|up\/down)|navigate\b|select\s+an?\s+option)/i
const PROMPT_LEAD_RE =
  /^(?:do you want|would you like|allow|approve|run|proceed|select|choose|pick|continue|trust|question|permission|confirm|apply|delete|overwrite|edit|write|execute|create|which|what|how|should)\b/i
const PRIMARY_LABEL_RE =
  /^(?:yes\b|allow\b|approve\b|proceed\b|confirm\b|run\b)/i
const AGY_PLAN_REVIEW_RE =
  /\b(?:plan\s+review|review(?:ing)?\s+(?:the\s+)?(?:implementation\s+)?plan|implementation_plan\.md|plan\s+ready\s+for\s+review)\b/i
const AGY_PLAN_TEXT_RE =
  /(?:(?:type|enter|write|leave|provide|send|add)\s+(?:your\s+)?(?:feedback|comments?|reply|changes|response|instructions)|(?:approve|proceed)\s+or\s+(?:type|enter|reply|provide)|feedback\s*:)/i
const AGY_HIDDEN_LINES_RE = /^(?:┃\s*)?⋯\s*\(\d+\s+lines?\s+hidden\)$/u
const AGY_MODEL_FOOTER_RE =
  /\S\s+·\s+(?:none|minimal|extra-low|low|medium|high|xhigh|max)\s*$/i
const AGY_APPROVAL_CALL_RE = /^[●•]\s*([\w.:-]+)\(([\s\S]*)\)$/u

/** Verified key chords for Antigravity's `┃` subagent approval bar. */
const AGY_SUBAGENT_APPROVE_KEYS = ['ctrl+k'] as const
export const AGY_SUBAGENT_DENY_KEYS = ['alt+j', '2', 'esc'] as const

const MAX_SCREEN_CHARS = 16_384
const MAX_PROMPT_LOOKBACK = 12
const MAX_SCAN_ROWS = 40

export type ApprovalParseInput = {
  screen: string
  kind?: 'permission' | 'question' | 'auth' | null
  engine: string
  msg?: string
}

function normalizeKind(raw?: string | null): HerdrApprovalKind {
  if (raw === 'question' || raw === 'auth' || raw === 'permission') return raw
  return 'permission'
}

function fallbackTitle(kind: HerdrApprovalKind): string {
  const t = getMainTranslator()
  if (kind === 'question') return t('main.herdr.approval.needsAnswer')
  if (kind === 'auth') return t('main.herdr.approval.authRequired')
  return t('main.herdr.approval.required')
}

/** True when `title` matches any locale's generic fallback approval heading. */
export function isGenericApprovalTitle(title: string): boolean {
  const trimmed = title.trim()
  if (!trimmed) return true
  for (const locale of SUPPORTED_LOCALES) {
    const t = createTranslator(locale)
    if (
      trimmed === t('main.herdr.approval.required') ||
      trimmed === t('main.herdr.approval.needsAnswer') ||
      trimmed === t('main.herdr.approval.authRequired')
    ) {
      return true
    }
  }
  return false
}

function isFooterLine(line: string): boolean {
  const trimmed = line.trim()
  return (
    !trimmed ||
    DIVIDER_RE.test(trimmed) ||
    HINT_OR_FOOTER_RE.test(trimmed) ||
    AGY_MODEL_FOOTER_RE.test(trimmed)
  )
}

function findPromptLine(
  lines: readonly string[],
  beforeIndex: number,
  allowColon = true,
): string | null {
  const start = Math.max(0, beforeIndex - MAX_PROMPT_LOOKBACK)
  for (let i = beforeIndex - 1; i >= start; i--) {
    const trimmed = lines[i]!.trim()
    if (!trimmed || DIVIDER_RE.test(trimmed)) continue
    if (trimmed.endsWith('?') || PROMPT_LEAD_RE.test(trimmed)) return trimmed
    if (allowColon && trimmed.endsWith(':')) return trimmed
  }
  return null
}

function promptWraps(raw: string, line: string): boolean {
  if (
    !line ||
    !raw ||
    raw.startsWith(' ') ||
    raw.startsWith('\t') ||
    trimFrame(raw) !== raw.trim()
  ) {
    return false
  }
  if (
    NUMBERED_ROW_EXT_RE.test(line) ||
    PROMPT_CLOSING_RE.test(line) ||
    isRule(line) ||
    PI_RULE_ROW_RE.test(raw) ||
    allIn(line, '─━═╭╮╰╯')
  ) {
    return false
  }
  return !PROMPT_HINT_RE.test(line.replace(PAREN_RE, ''))
}

function promptJoin(label: string, more: string): string {
  if (!label) return more
  const l = [...label]
  const m = [...more]
  if (terminalCellWidth(l.at(-1)!) === 2 && terminalCellWidth(m[0]!) === 2) {
    return label + more
  }
  return `${label} ${more}`
}

function keysRowAfter(
  raw: readonly string[],
  start: number,
  end: number,
): number {
  for (let i = start + 1; i < end && i < raw.length; i++) {
    const t = trimFrame(raw[i]!)
    if (t && PROMPT_HINT_RE.test(t.replace(PAREN_RE, ''))) return i
  }
  return -1
}

type NumberedMenuMatch = {
  endRow: number
  prompt: HerdrParsedApproval
}

function parseNumberedMenu(
  wholeInput: readonly string[],
  kind: HerdrApprovalKind,
  sanitizedScreen: string,
  msg: string | undefined,
): NumberedMenuMatch | null {
  let whole = wholeInput
  const off = Math.max(0, whole.length - MAX_SCAN_ROWS)
  let raw = whole.slice(off)
  const col = dividerColumn(raw) ?? panelColumn(raw)
  if (col !== null) {
    whole = whole.map((line) => prefixColumns(line, col))
    raw = whole.slice(off)
  }
  const lines = raw.map(trimFrame)

  type SubmitMatch = { label: string; after: number; selected: boolean }
  type CandidateOption = {
    number: string
    label: string
    selected: boolean
    cursorMarker: boolean
    bulletMarker: boolean
    checked?: boolean
  }
  type BestMenu = {
    start: number
    end: number
    options: CandidateOption[]
    submit: SubmitMatch | null
    base: number
    moreBelow: number
  }

  let best: BestMenu | null = null
  let current: CandidateOption[] = []
  let submit: SubmitMatch | null = null
  let start = 0
  let base = 1
  let wrapAt = -1

  const anyChecked = () => current.some((o) => o.checked !== undefined)

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const moreMatch = PROMPT_MORE_RE.exec(line)
    if (
      moreMatch &&
      best &&
      best.start === start &&
      current.length === best.options.length
    ) {
      best.moreBelow = Number.parseInt(moreMatch[1]!, 10)
      continue
    }

    if (i === wrapAt + 1 && current.length > 0 && promptWraps(raw[i]!, line)) {
      const last = current[current.length - 1]!
      last.label = promptJoin(last.label, line)
      wrapAt = i
      if (current.length >= 2) {
        best = {
          start,
          end: i,
          options: current.map((o) => ({ ...o })),
          submit,
          base,
          moreBelow: 0,
        }
      }
      continue
    }

    const closing = PROMPT_CLOSING_RE.exec(line)
    if (closing && current.length > 0 && anyChecked()) {
      submit = {
        label: closing[2]!,
        after: current.length,
        selected: Boolean(closing[1]),
      }
      if (current.length >= 2) {
        best = {
          start,
          end: i,
          options: current.map((o) => ({ ...o })),
          submit,
          base,
          moreBelow: 0,
        }
      }
      continue
    }

    const m = NUMBERED_ROW_EXT_RE.exec(line)
    if (!m) continue
    const numStr = m[3]!
    const scrollMarker = m[2] ?? ''
    if (numStr === '1' || (scrollMarker.startsWith('↑') && numStr !== '0')) {
      current = []
      submit = null
      start = i
      base = Number.parseInt(numStr, 10)
    } else if (numStr !== String(base + current.length)) {
      current = []
      submit = null
      base = 1
      continue
    }

    let label = (m[4] ?? '').trim()
    let checked: boolean | undefined
    const boxMatch = PROMPT_BOX_RE.exec(label)
    if (boxMatch) {
      checked = boxMatch[2] ? boxMatch[2] === '☑' : boxMatch[1] !== ' '
      label = label.slice(boxMatch[0].length).trim()
    }
    const markerChar = m[1]?.trim() ?? ''
    const cursorMarker = CURSOR_MARKERS.has(markerChar)
    const bulletMarker = markerChar === '•'
    current = [
      ...current,
      {
        number: numStr,
        label,
        selected: cursorMarker || bulletMarker,
        cursorMarker,
        bulletMarker,
        ...(checked !== undefined ? { checked } : {}),
      },
    ]
    wrapAt = i
    if (current.length >= 2) {
      best = {
        start,
        end: i,
        options: current.map((o) => ({ ...o })),
        submit,
        base,
        moreBelow: 0,
      }
    }
  }

  if (!best) return null
  if (best.options.some((o) => !o.label)) return null
  const h = hintRow(raw)
  if (
    inputBoxBelow(raw, best.end) ||
    isInsideLiveInputBox(raw, best.start, best.end, h >= 0 ? h : best.end)
  ) {
    return null
  }

  // Reject ambiguous screens with multiple cursor markers (`> 1. One\n> 2. Two`).
  const cursorCount = best.options.filter((o) => o.cursorMarker).length
  if (cursorCount > 1) return null

  const above = lines.slice(0, best.start)
  let questionRow = -1
  let question: string | null = null
  for (let k = above.length - 1; k >= 0; k--) {
    const candidate = above[k]!
    if (candidate && !allIn(candidate, '─━═╭╮╰╯')) {
      question = candidate
      questionRow = k
      break
    }
  }

  const hasHint = h > best.start && !underInputBox(raw, h)
  const hasSelection = best.options.some((o) => o.selected)
  const hasCheckbox = best.options.some((o) => o.checked !== undefined)
  const hasSubmit = best.submit !== null
  const isPromptQuestion = Boolean(
    question &&
      (question.endsWith('?') ||
        QUESTION_HEADER_RE.test(question) ||
        PROMPT_LEAD_RE.test(question)),
  )

  // Guard against plain markdown summaries (`Summary:\n1. A\n2. B`) with no menu cues.
  if (
    !hasSubmit &&
    !hasCheckbox &&
    !hasSelection &&
    !hasHint &&
    !isPromptQuestion
  ) {
    return null
  }

  const trimmedMsg = msg?.trim()
  const title = question ?? trimmedMsg
  if (!title) return null

  let cancel = false
  let hints: string | undefined
  let spaceToggles = false
  if (h >= 0) {
    cancel = ESC_RE.test(trimFrame(raw[h]!).replace(PAREN_RE, ''))
    if (h > best.start) {
      const keyRow = keysRowAfter(raw, best.end, h)
      const effectiveRow = keyRow >= 0 ? keyRow : h
      const text = trimFrame(raw[effectiveRow]!)
      if (text) {
        hints = text
        spaceToggles = SPACE_TOGGLE_RE.test(text)
      }
    }
  }

  const submitObj: HerdrApprovalSubmit | undefined = best.submit
    ? { label: best.submit.label, row: best.submit.after }
    : undefined

  let cursor = -1
  if (best.submit?.selected) {
    cursor = best.submit.after
  } else {
    const selIdx = best.options.findIndex((o) => o.selected)
    if (selIdx >= 0) {
      cursor = rowOfApprovalOption({ submit: submitObj }, selIdx)
    }
  }

  const lastCheckedIdx = best.options.reduce(
    (acc, opt, idx) => (opt.checked !== undefined ? idx : acc),
    -1,
  )
  const selectedIndex = best.options.findIndex((o) => o.selected)
  const options: HerdrApprovalOption[] = best.options.map((opt, idx) => {
    const isPrimary =
      selectedIndex >= 0
        ? idx === selectedIndex
        : idx === 0 && PRIMARY_LABEL_RE.test(opt.label)
    const freeText =
      isFreeTextPlaceholderLabel(opt.label) ||
      (Boolean(submitObj) &&
        opt.checked !== undefined &&
        idx === lastCheckedIdx)
    return {
      number: opt.number,
      label: opt.label,
      keys: [opt.number, 'enter'],
      ...(isPrimary ? { primary: true } : {}),
      ...(opt.selected ? { selected: true } : {}),
      ...(opt.checked !== undefined ? { checked: opt.checked } : {}),
      ...(freeText ? { freeText: true } : {}),
    }
  })

  const context =
    questionRow >= 0 ? extractPromptContext(whole, off + questionRow) : null
  const moreAbove = best.base - 1

  return {
    endRow: best.end,
    prompt: {
      kind,
      mode: 'numbered',
      title,
      screen: sanitizedScreen,
      options,
      ...(context ? { context } : {}),
      ...(submitObj ? { submit: submitObj } : {}),
      cursor,
      bare: false,
      cancel,
      ...(hints ? { hints } : {}),
      ...(spaceToggles ? { spaceToggles: true } : {}),
      ...(moreAbove > 0 ? { moreAbove } : {}),
      ...(best.moreBelow > 0 ? { moreBelow: best.moreBelow } : {}),
    },
  }
}

function parseConfirmPrompt(
  lines: readonly string[],
  msg: string | undefined,
): { title: string; options: ParsedApprovalOption[] } | null {
  let checked = 0
  for (let i = lines.length - 1; i >= 0 && checked < 3; i--) {
    const trimmed = lines[i]!.trim()
    if (!trimmed || DIVIDER_RE.test(trimmed)) continue
    checked++
    const match = CONFIRM_RE.exec(trimmed)
    if (!match) {
      if (isFooterLine(trimmed)) continue
      return null
    }
    if (inputBoxBelow(lines, i) || isInsideLiveInputBox(lines, i, i, i)) {
      return null
    }
    const prefix = match[1]!.trim()
    const tag = match[2] ?? match[3] ?? ''
    const defaultNo = tag === 'y/N'
    const title = prefix || findPromptLine(lines, i) || msg?.trim()
    if (!title) return null
    const t = getMainTranslator()
    return {
      title,
      options: [
        {
          number: '1',
          label: t('main.herdr.approval.yes'),
          keys: ['y', 'enter'],
          ...(!defaultNo ? { primary: true } : {}),
        },
        {
          number: '2',
          label: t('main.herdr.approval.no'),
          keys: ['n', 'enter'],
          ...(defaultNo ? { primary: true } : {}),
        },
      ],
    }
  }
  return null
}

/**
 * Detects Antigravity's `┃ ... ctrl+k approve · alt+j manage` subagent approval bar
 * sitting immediately above the horizontal rule of the live input box.
 */
function parseAgySubagentApproval(
  lines: readonly string[],
  msg: string | undefined,
  kind: HerdrApprovalKind,
): {
  title: string
  options: ParsedApprovalOption[]
  context?: HerdrApprovalContext
} | null {
  const keysRow = hasAgySubagentApprovalRow(lines)
  if (keysRow < 0) return null

  let top = keysRow
  while (top > 0 && /^\s*┃/.test(lines[top - 1]!)) top--

  let question = ''
  const body: string[] = []
  for (let i = top; i < keysRow; i++) {
    const trimmed = trimFrame(lines[i]!)
    if (!trimmed || AGY_RULE_ONLY_RE.test(trimmed)) continue
    if (!question) {
      question = trimmed
    } else {
      body.push(trimmed)
    }
  }

  let context: HerdrApprovalContext | undefined
  if (body.length > 0) {
    const joined = body.join('\n')
    const callMatch = AGY_APPROVAL_CALL_RE.exec(joined)
    if (callMatch) {
      context = {
        title: callMatch[1]!,
        detail: [],
        command: callMatch[2]!,
        notes: [],
      }
    } else {
      context = { title: '', detail: body, notes: [] }
    }
  }

  const t = getMainTranslator()
  return {
    title: question || msg?.trim() || fallbackTitle(kind),
    options: [
      {
        number: '1',
        label: t('main.herdr.approval.approve'),
        keys: [...AGY_SUBAGENT_APPROVE_KEYS],
        primary: true,
      },
      {
        number: '2',
        label: t('main.herdr.approval.deny'),
        keys: [...AGY_SUBAGENT_DENY_KEYS],
      },
    ],
    ...(context ? { context } : {}),
  }
}

/**
 * Parse a terminal screen into a truth-driven approval card descriptor.
 * Supports numbered menus, multi-select checkboxes, scrollable menus, bare/cycleable
 * dialogs, Agy subagent approval bars, confirm prompts, and Agy plan-review text input;
 * falls back to `inline-terminal` when ambiguous.
 */
export function parseApprovalScreen(input: ApprovalParseInput): ParsedApproval {
  const kind = normalizeKind(input.kind)
  const engine = normalizeEngine(input.engine)
  const screen = sanitizeText(input.screen.trimEnd(), MAX_SCREEN_CHARS)
  const plain = stripAnsi(input.screen, 'basic')
  const rawLines = plain.split(/\r?\n/).map((line) => line.trimEnd())
  while (rawLines.length > 0 && !rawLines.at(-1)!.trim()) rawLines.pop()
  const whole = blankHcNotes(rawLines)

  const trimmedMsg = input.msg?.trim()

  // Never allow blind one-click approval when Antigravity folded lines of a command or diff.
  if (
    engine === 'agy' &&
    whole.some((line) => AGY_HIDDEN_LINES_RE.test(line.trim()))
  ) {
    return {
      kind,
      mode: 'inline-terminal',
      title: trimmedMsg || fallbackTitle(kind),
      screen,
    }
  }

  // Antigravity renders subagent approvals in a `┃` bar directly above the live input box.
  if (engine === 'agy') {
    const agySubagent = parseAgySubagentApproval(whole, trimmedMsg, kind)
    if (agySubagent) {
      return {
        kind,
        mode: 'confirm',
        title: agySubagent.title,
        screen,
        options: agySubagent.options,
        ...(agySubagent.context ? { context: agySubagent.context } : {}),
        cursor: -1,
        cancel: false,
      }
    }
  }

  const numbered = parseNumberedMenu(whole, kind, screen, trimmedMsg)
  const scanRaw = whole.slice(Math.max(0, whole.length - MAX_SCAN_ROWS))
  const bare = parseBarePromptAt(
    scanRaw,
    kind,
    screen,
    trimmedMsg || fallbackTitle(kind),
  )

  // Antigravity plan review reports `blocked` yet expects a free-form text reply.
  if (
    engine === 'agy' &&
    !numbered &&
    !bare &&
    (AGY_PLAN_REVIEW_RE.test(plain) ||
      (trimmedMsg ? AGY_PLAN_REVIEW_RE.test(trimmedMsg) : false)) &&
    AGY_PLAN_TEXT_RE.test(plain)
  ) {
    return {
      kind,
      mode: 'text-input',
      title: trimmedMsg || 'Plan review',
      screen,
    }
  }

  // An unnumbered menu below a numbered list is the active dialog (e.g. pi `/model` under a summary).
  if (numbered && bare && bare.firstRow > numbered.endRow) {
    return bare.prompt
  }

  if (numbered) {
    return numbered.prompt
  }

  if (bare) {
    return bare.prompt
  }

  const confirm = parseConfirmPrompt(whole, trimmedMsg)
  if (confirm) {
    return {
      kind,
      mode: 'confirm',
      title: confirm.title,
      screen,
      options: confirm.options,
      cursor: -1,
      cancel: false,
    }
  }

  return {
    kind,
    mode: 'inline-terminal',
    title: trimmedMsg || fallbackTitle(kind),
    screen,
  }
}

/**
 * Parses an unreported interactive dialog from a non-`blocked` screen (e.g. trust
 * dialogs, `pi` select menus, `agy` quota dialogs). Returns `null` unless the screen
 * clearly shows an active dialog (not the live input box) with actionable controls.
 */
export function parseUnreportedApprovalScreen(
  input: ApprovalParseInput,
): ParsedApproval | null {
  const { facts } = inspectTerminalScreen({
    screen: input.screen,
    engine: input.engine,
  })
  if (!facts.screenDialog || facts.agyModelGoBack) {
    return null
  }
  const parsed = parseApprovalScreen(input)
  if (parsed.mode === 'inline-terminal') return null
  return parsed
}
