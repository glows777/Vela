import { createTranslator, SUPPORTED_LOCALES } from '../../shared/i18n/index.ts'
import { getMainTranslator } from '../i18n.ts'
import { stripAnsi } from './ansi.ts'
import { normalizeEngine, sanitizeText } from './parsers/normalize.ts'
import type { ParsedApproval, ParsedApprovalOption } from './parsers/types.ts'

const DIVIDER_RE = /^[\s─━═\-_*·]+$/
const NUMBERED_ROW_RE = /^\s*(?:([❯›>▸•])\s+)?(\d+)\.\s+(.+)$/
const CURSOR_MARKERS = new Set(['❯', '›', '>', '▸'])
const MULTI_SELECT_PREFIX_RE = /^(?:\[[ xX✓]\]|☐|☑)\s/
const CONFIRM_RE =
  /^(.*?)\s*(?:\[(Y\/n|y\/N|y\/n|Y\/N)\]|\((Y\/n|y\/N|y\/n|Y\/N)\))\s*[:?]?\s*$/
const HINT_OR_FOOTER_RE =
  /^(?:↑\/↓\s|esc\s+to\s+(?:cancel|close|skip|go back)|enter\s+to\s+(?:confirm|select|submit)|press\s+(?:enter|esc|a key)|ctrl\+[a-z]\b|shift\+tab\b|use\s+(?:arrow|up\/down)|navigate\b|select\s+an?\s+option)/i
const PROMPT_HINT_RE =
  /(?:esc\b.*(?:cancel|skip)|enter\b.*(?:confirm|select|submit)|↑\/↓|navigate|to\s+select|to\s+confirm)/i
const PROMPT_LEAD_RE =
  /^(?:do you want|would you like|allow|approve|run|proceed|select|choose|pick|continue|trust|question|permission|confirm|apply|delete|overwrite|edit|write|execute|create)\b/i
const PRIMARY_LABEL_RE =
  /^(?:yes\b|allow\b|approve\b|proceed\b|confirm\b|run\b)/i
const AGY_PLAN_REVIEW_RE =
  /\b(?:plan\s+review|review(?:ing)?\s+(?:the\s+)?(?:implementation\s+)?plan|implementation_plan\.md|plan\s+ready\s+for\s+review)\b/i
const AGY_PLAN_TEXT_RE =
  /(?:(?:type|enter|write|leave|provide|send|add)\s+(?:your\s+)?(?:feedback|comments?|reply|changes|response|instructions)|(?:approve|proceed)\s+or\s+(?:type|enter|reply|provide)|feedback\s*:)/i
const AGY_HIDDEN_LINES_RE = /^(?:┃\s*)?⋯\s*\(\d+\s+lines?\s+hidden\)$/u
const AGY_MODEL_FOOTER_RE =
  /\S\s+·\s+(?:none|minimal|extra-low|low|medium|high|xhigh|max)\s*$/i
const AGY_BAR_RE = /^\s*┃/
const AGY_SUBAGENT_KEYS_RE = /^ctrl\+k approve\b.*\balt\+j manage\b/i
const AGY_RULE_ONLY_RE = /^[─━═]{3,}$/

/** Verified key chords for Antigravity's `┃` subagent approval bar. */
const AGY_SUBAGENT_APPROVE_KEYS = ['ctrl+k'] as const
export const AGY_SUBAGENT_DENY_KEYS = ['alt+j', '2', 'esc'] as const

const MAX_SCREEN_CHARS = 16_384
const MAX_TRAILING_FOOTERS = 4
const MAX_PROMPT_LOOKBACK = 12
const MAX_AGY_APPROVAL_SCAN = 40

export type ApprovalParseInput = {
  screen: string
  kind?: 'permission' | 'question' | 'auth' | null
  engine: string
  msg?: string
}

function normalizeKind(
  raw?: string | null,
): 'permission' | 'question' | 'auth' {
  if (raw === 'question' || raw === 'auth' || raw === 'permission') return raw
  return 'permission'
}

function fallbackTitle(kind: 'permission' | 'question' | 'auth'): string {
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

function parseNumberedMenu(
  lines: readonly string[],
  msg: string | undefined,
): { title: string; options: ParsedApprovalOption[] } | null {
  let end = lines.length - 1
  const footerLines: string[] = []
  let skippedFooters = 0

  while (end >= 0 && skippedFooters <= MAX_TRAILING_FOOTERS) {
    const line = lines[end]!.trim()
    if (!line || DIVIDER_RE.test(line)) {
      end--
      continue
    }
    if (isFooterLine(line)) {
      footerLines.push(line)
      skippedFooters++
      end--
      continue
    }
    break
  }

  if (end < 1) return null
  const footerText = footerLines.join(' ')
  if (/\bspace\s+toggle\b/i.test(footerText)) return null

  const rows: {
    index: number
    num: number
    label: string
    marker: string | undefined
  }[] = []
  for (let i = end; i >= 0; i--) {
    const match = NUMBERED_ROW_RE.exec(lines[i]!)
    if (!match) break
    const num = Number(match[2])
    const label = match[3]!.trim()
    if (!Number.isSafeInteger(num) || !label) return null
    rows.unshift({ index: i, num, label, marker: match[1] })
  }

  if (rows.length < 2) return null
  for (let i = 0; i < rows.length; i++) {
    if (rows[i]!.num !== i + 1) return null
    if (MULTI_SELECT_PREFIX_RE.test(rows[i]!.label)) return null
  }

  const cursorRows = rows.filter(
    (row) => row.marker !== undefined && CURSOR_MARKERS.has(row.marker),
  )
  if (cursorRows.length > 1) return null

  const bulletRows = rows.filter((row) => row.marker === '•')
  const selectedIndex =
    cursorRows.length === 1
      ? rows.indexOf(cursorRows[0]!)
      : bulletRows.length === 1
        ? rows.indexOf(bulletRows[0]!)
        : -1

  const firstRowIndex = rows[0]!.index
  const hasHint = PROMPT_HINT_RE.test(footerText)
  const promptLine = findPromptLine(
    lines,
    firstRowIndex,
    selectedIndex >= 0 || hasHint,
  )
  const trimmedMsg = msg?.trim()

  if (!promptLine && !trimmedMsg) return null
  if (!promptLine && selectedIndex < 0 && !hasHint) return null

  const title = promptLine ?? trimmedMsg!
  const options: ParsedApprovalOption[] = rows.map((row, idx) => {
    const isPrimary =
      selectedIndex >= 0
        ? idx === selectedIndex
        : idx === 0 && PRIMARY_LABEL_RE.test(row.label)
    return {
      label: row.label,
      keys: [String(row.num), 'enter'],
      ...(isPrimary ? { primary: true } : {}),
    }
  })

  return { title, options }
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
          label: t('main.herdr.approval.yes'),
          keys: ['y', 'enter'],
          ...(!defaultNo ? { primary: true } : {}),
        },
        {
          label: t('main.herdr.approval.no'),
          keys: ['n', 'enter'],
          ...(defaultNo ? { primary: true } : {}),
        },
      ],
    }
  }
  return null
}

function trimAgyFrame(line: string): string {
  return line.replace(/^[\s│┃║]+|[\s│┃║]+$/g, '')
}

/**
 * Detects Antigravity's `┃ ... ctrl+k approve · alt+j manage` subagent approval bar
 * sitting immediately above the horizontal rule of the live input box.
 */
function parseAgySubagentApproval(
  lines: readonly string[],
  msg: string | undefined,
  kind: 'permission' | 'question' | 'auth',
): { title: string; options: ParsedApprovalOption[] } | null {
  const floor = Math.max(0, lines.length - MAX_AGY_APPROVAL_SCAN)
  let keysRow = -1
  for (let i = lines.length - 1; i >= floor; i--) {
    if (
      !AGY_BAR_RE.test(lines[i]!) ||
      !AGY_SUBAGENT_KEYS_RE.test(trimAgyFrame(lines[i]!))
    ) {
      continue
    }
    for (let j = i + 1; j < lines.length; j++) {
      const next = trimAgyFrame(lines[j]!)
      if (!next) continue
      if (AGY_RULE_ONLY_RE.test(next)) keysRow = i
      break
    }
    break
  }
  if (keysRow < 0) return null

  let top = keysRow
  while (top > 0 && AGY_BAR_RE.test(lines[top - 1]!)) top--

  let question = ''
  for (let i = top; i < keysRow; i++) {
    const trimmed = trimAgyFrame(lines[i]!)
    if (!trimmed || AGY_RULE_ONLY_RE.test(trimmed)) continue
    question = trimmed
    break
  }

  const t = getMainTranslator()
  return {
    title: question || msg?.trim() || fallbackTitle(kind),
    options: [
      {
        label: t('main.herdr.approval.approve'),
        keys: [...AGY_SUBAGENT_APPROVE_KEYS],
        primary: true,
      },
      {
        label: t('main.herdr.approval.deny'),
        keys: [...AGY_SUBAGENT_DENY_KEYS],
      },
    ],
  }
}

/**
 * Parse a `blocked` terminal screen into a truth-driven approval card descriptor.
 * Never fabricates options or guesses keys; falls back to `inline-terminal` when ambiguous.
 */
export function parseApprovalScreen(input: ApprovalParseInput): ParsedApproval {
  const kind = normalizeKind(input.kind)
  const engine = normalizeEngine(input.engine)
  const screen = sanitizeText(input.screen.trimEnd(), MAX_SCREEN_CHARS)
  const plain = stripAnsi(input.screen, 'basic')
  const lines = plain.split(/\r?\n/).map((line) => line.trimEnd())
  while (lines.length > 0 && !lines.at(-1)!.trim()) lines.pop()

  const trimmedMsg = input.msg?.trim()

  // Never allow blind one-click approval when Antigravity folded lines of a command or diff.
  if (
    engine === 'agy' &&
    lines.some((line) => AGY_HIDDEN_LINES_RE.test(line.trim()))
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
    const agySubagent = parseAgySubagentApproval(lines, trimmedMsg, kind)
    if (agySubagent) {
      return {
        kind,
        mode: 'confirm',
        title: agySubagent.title,
        screen,
        options: agySubagent.options,
      }
    }
  }

  const numbered = parseNumberedMenu(lines, trimmedMsg)

  // Antigravity plan review reports `blocked` yet expects a free-form text reply.
  if (
    engine === 'agy' &&
    !numbered &&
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

  if (numbered) {
    return {
      kind,
      mode: 'numbered',
      title: numbered.title,
      screen,
      options: numbered.options,
    }
  }

  const confirm = parseConfirmPrompt(lines, trimmedMsg)
  if (confirm) {
    return {
      kind,
      mode: 'confirm',
      title: confirm.title,
      screen,
      options: confirm.options,
    }
  }

  return {
    kind,
    mode: 'inline-terminal',
    title: trimmedMsg || fallbackTitle(kind),
    screen,
  }
}
