/**
 * Pure parser for structured `AskUserQuestion` / `ask_user_question` / `ask_question` / `ask`
 * Q&A transcript cards across Claude Code, Antigravity (`agy`), `pi`, and `vela`.
 * Zero Node/Electron dependencies so Host, Renderer, and tests share one implementation.
 */

import type { MessageToolCall } from './bridge.ts'

const ASK_QUESTION_TOOL_NAMES: ReadonlySet<string> = new Set([
  'AskUserQuestion',
  'ask_user_question',
  'ask_question',
  'ask',
])

function isAskQuestionToolName(name: string | undefined): boolean {
  return Boolean(name && ASK_QUESTION_TOOL_NAMES.has(name))
}

type AskCardOption = {
  /** Original option label as passed in tool input. */
  label: string
  /** Display label with trailing `(Recommended)` suffix separated into `recommended`. */
  displayLabel: string
  recommended: boolean
  description?: string
}

type AskCardQuestion = {
  question: string
  header?: string
  options: AskCardOption[]
  multiSelect: boolean
  isSecret?: boolean
}

export type AskCardQuestionRow = {
  question: AskCardQuestion
  /** Matched `AskCardOption.label` values selected by the user. */
  selected: string[]
  /** Write-in / custom answer text when not matching a preset option. */
  custom: string
}

type ParsedAskCardState = 'waiting' | 'answered' | 'unanswered' | 'dismissed'

export type ParsedAskCard = {
  state: ParsedAskCardState
  rows: AskCardQuestionRow[]
  errorText?: string
}

const RECOMMENDED_SUFFIX_RE = /\s*\(recommended\)\s*$/i
const UNANSWERED_OUTPUT_RE =
  /^(?:the\s+user\s+did\s+not\s+answer\b|user\s+(?:declined|cancel+ed|dismissed|skipped)\b|dismissed\b|skipped\b|no\s+answer\s+provided\b)/i
const PI_ANSWERS_JSON_PREFIX_RE =
  /^(?:User answers:|No answer before the timeout; submitted the form's current values:|Ask interrupted by message\. Answers the user gave before it:)\s*/i

function asObj(val: unknown): Record<string, unknown> | null {
  return typeof val === 'object' && val !== null && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null
}

function splitRecommendedLabel(raw: string): {
  displayLabel: string
  recommended: boolean
} {
  const trimmed = raw.trim()
  if (!RECOMMENDED_SUFFIX_RE.test(trimmed)) {
    return { displayLabel: trimmed, recommended: false }
  }
  const stripped = trimmed.replace(RECOMMENDED_SUFFIX_RE, '').trim()
  return {
    displayLabel: stripped || trimmed,
    recommended: Boolean(stripped),
  }
}

function normalizeOption(raw: unknown): AskCardOption | null {
  if (typeof raw === 'string') {
    const label = raw.trim()
    if (!label) return null
    const { displayLabel, recommended } = splitRecommendedLabel(label)
    return { label, displayLabel, recommended }
  }
  const obj = asObj(raw)
  if (!obj) return null
  const rawLabel =
    typeof obj.label === 'string'
      ? obj.label
      : typeof obj.title === 'string'
        ? obj.title
        : typeof obj.value === 'string'
          ? obj.value
          : ''
  const label = rawLabel.trim()
  if (!label) return null
  const { displayLabel, recommended } = splitRecommendedLabel(label)
  const description =
    typeof obj.description === 'string' && obj.description.trim()
      ? obj.description.trim()
      : undefined
  return {
    label,
    displayLabel,
    recommended,
    ...(description ? { description } : {}),
  }
}

function normalizeQuestionEntry(raw: unknown): AskCardQuestion | null {
  const obj = asObj(raw)
  if (!obj) return null
  const qText =
    typeof obj.question === 'string'
      ? obj.question.trim()
      : typeof obj.prompt === 'string'
        ? obj.prompt.trim()
        : typeof obj.title === 'string'
          ? obj.title.trim()
          : ''
  if (!qText) return null
  const header =
    typeof obj.header === 'string' && obj.header.trim()
      ? obj.header.trim()
      : undefined
  const rawOpts = Array.isArray(obj.options)
    ? obj.options
    : Array.isArray(obj.choices)
      ? obj.choices
      : []
  const options: AskCardOption[] = []
  for (const item of rawOpts) {
    const parsed = normalizeOption(item)
    if (parsed) options.push(parsed)
  }
  const multiSelect =
    obj.multiSelect === true ||
    obj.multi === true ||
    obj.is_multi_select === true ||
    obj.allowMultiple === true
  const isSecret = obj.isSecret === true || obj.secret === true
  return {
    question: qText,
    ...(header ? { header } : {}),
    options,
    multiSelect,
    ...(isSecret ? { isSecret: true } : {}),
  }
}

/** Parses normalized questions from `AskUserQuestion` / `ask_question` / `ask` tool input. */
function parseAskCardQuestions(input: unknown): AskCardQuestion[] {
  let target = input
  if (typeof target === 'string') {
    const trimmed = target.trim()
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        target = JSON.parse(trimmed)
      } catch {
        return []
      }
    } else {
      return []
    }
  }
  if (Array.isArray(target)) {
    return target
      .map(normalizeQuestionEntry)
      .filter((q): q is AskCardQuestion => q !== null)
  }
  const obj = asObj(target)
  if (!obj) return []
  const rawList = Array.isArray(obj.questions)
    ? obj.questions
    : Array.isArray(asObj(obj.rawInput)?.questions)
      ? (asObj(obj.rawInput)!.questions as unknown[])
      : null
  if (rawList && rawList.length > 0) {
    return rawList
      .map(normalizeQuestionEntry)
      .filter((q): q is AskCardQuestion => q !== null)
  }
  const single = normalizeQuestionEntry(obj)
  return single ? [single] : []
}

/**
 * Reads Claude Code / Agy `"<question>"="<answer>"` tool result strings back into a
 * question->answer map (handling `" selected preview:`, `" notes: `, multi-question
 * `", "<next>"="`, and sentence suffixes like `". You can now continue`).
 */
function extractClaudeStyleAskAnswers(
  result: string,
  questions: readonly string[],
): Map<string, string> {
  const out = new Map<string, string>()
  if (!result || questions.length === 0) return out
  let at = 0
  const tails = [
    '". You can now continue',
    '". Read the answers',
    '". They also wrote',
    '". Call ',
  ]
  for (let i = 0; i < questions.length; i++) {
    const q = questions[i]!
    const key = `"${q}"="`
    const rel = result.indexOf(key, at)
    if (rel < 0) continue
    const start = rel + key.length
    const rest = result.slice(start)
    let end = -1
    const take = (sep: string) => {
      const k = rest.indexOf(sep)
      if (k >= 0 && (end < 0 || k < end)) end = k
    }
    take('" selected preview:')
    take('" notes: ')
    for (let nextIdx = i + 1; nextIdx < questions.length; nextIdx++) {
      take(`", "${questions[nextIdx]!}"=`)
    }
    for (const tail of tails) take(tail)
    if (end < 0) end = rest.lastIndexOf('"')
    if (end < 0) continue
    out.set(q, rest.slice(0, end))
    at = start + end
  }
  return out
}

function coerceAnswerString(raw: unknown): string {
  if (typeof raw === 'string') return raw.trim()
  if (typeof raw === 'number' || typeof raw === 'boolean') return String(raw)
  if (Array.isArray(raw)) {
    return raw.map(coerceAnswerString).filter(Boolean).join(', ')
  }
  const obj = asObj(raw)
  if (!obj) return ''
  if (typeof obj.answer === 'string') return obj.answer.trim()
  if (typeof obj.custom === 'string' && obj.custom.trim()) {
    return obj.custom.trim()
  }
  if (Array.isArray(obj.selected)) return coerceAnswerString(obj.selected)
  if (typeof obj.value === 'string') return obj.value.trim()
  return ''
}

function parseJsonAskOutput(
  output: string,
  questions: readonly AskCardQuestion[],
): { answers: Map<string, string>; skipped: boolean } | null {
  const stripped = output.trim().replace(PI_ANSWERS_JSON_PREFIX_RE, '').trim()
  if (!stripped.startsWith('{')) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(stripped)
  } catch {
    return null
  }
  const root = asObj(parsed)
  if (!root) return null
  const skipped =
    root.skipped === true ||
    root.dismissed === true ||
    root.cancelled === true ||
    root.canceled === true
  const answers = new Map<string, string>()

  if (Array.isArray(root.answers)) {
    root.answers.forEach((entry, idx) => {
      const rec = asObj(entry)
      if (!rec) return
      const key =
        (typeof rec.question === 'string' && rec.question.trim()) ||
        questions[idx]?.question ||
        ''
      const val = coerceAnswerString(rec)
      if (key && val) answers.set(key, val)
    })
    return { answers, skipped }
  }

  const mapSource = asObj(root.answers) ?? root
  const entries = Object.entries(mapSource).filter(
    ([k]) =>
      k !== 'skipped' &&
      k !== 'dismissed' &&
      k !== 'cancelled' &&
      k !== 'canceled',
  )
  for (const q of questions) {
    if (Object.hasOwn(mapSource, q.question)) {
      const val = coerceAnswerString(mapSource[q.question])
      if (val) answers.set(q.question, val)
    } else if (q.header && Object.hasOwn(mapSource, q.header)) {
      const val = coerceAnswerString(mapSource[q.header])
      if (val) answers.set(q.question, val)
    }
  }
  if (
    answers.size === 0 &&
    questions.length === 1 &&
    entries.length === 1 &&
    asObj(root.answers) === null
  ) {
    const val = coerceAnswerString(entries[0]![1])
    if (val) answers.set(questions[0]!.question, val)
  }
  if (answers.size === 0 && asObj(root.answers) === null && !skipped) {
    return null
  }
  return { answers, skipped }
}

function matchAnswerAgainstOptions(
  question: AskCardQuestion,
  rawAnswer: string,
): { selected: string[]; custom: string } {
  const answer = rawAnswer.trim()
  if (!answer) return { selected: [], custom: '' }

  const byExact = new Map<string, string>()
  for (const opt of question.options) {
    byExact.set(opt.label, opt.label)
    byExact.set(opt.displayLabel, opt.label)
    byExact.set(opt.label.toLowerCase(), opt.label)
    byExact.set(opt.displayLabel.toLowerCase(), opt.label)
  }

  if (!question.multiSelect) {
    const direct =
      byExact.get(answer) ?? byExact.get(answer.toLowerCase()) ?? null
    return direct
      ? { selected: [direct], custom: '' }
      : {
          selected: [],
          custom: question.isSecret ? '••••••' : answer,
        }
  }

  // Greedy match known options containing commas first, then split remaining tokens by comma.
  let remaining = answer
  const selectedSet = new Set<string>()
  const sortedOpts = [...question.options].sort(
    (a, b) => b.label.length - a.label.length,
  )
  for (const opt of sortedOpts) {
    for (const candidate of [opt.label, opt.displayLabel]) {
      if (!candidate.includes(',')) continue
      const idx = remaining.indexOf(candidate)
      if (idx >= 0) {
        selectedSet.add(opt.label)
        remaining = `${remaining.slice(0, idx)},${remaining.slice(idx + candidate.length)}`
        break
      }
    }
  }

  const customParts: string[] = []
  for (const rawPart of remaining.split(',')) {
    const part = rawPart.trim()
    if (!part) continue
    const hit = byExact.get(part) ?? byExact.get(part.toLowerCase()) ?? null
    if (hit) {
      selectedSet.add(hit)
    } else {
      customParts.push(part)
    }
  }

  const selected = question.options
    .map((o) => o.label)
    .filter((label) => selectedSet.has(label))
  const rawCustom = customParts.join(', ')
  return {
    selected,
    custom: rawCustom && question.isSecret ? '••••••' : rawCustom,
  }
}

/**
 * Parses a `MessageToolCall` into a structured `ParsedAskCard`, or returns `null` when
 * the tool is not an interactive user-question call or its result cannot be represented
 * as a Q&A card (falling back safely to `ToolCard`).
 */
export function parseAskCardData(
  tool: Pick<
    MessageToolCall,
    'name' | 'input' | 'output' | 'status' | 'isError'
  >,
): ParsedAskCard | null {
  if (!isAskQuestionToolName(tool.name)) return null
  const questions = parseAskCardQuestions(tool.input)
  if (questions.length === 0) return null

  const emptyRows = (): AskCardQuestionRow[] =>
    questions.map((question) => ({ question, selected: [], custom: '' }))

  if (tool.status === 'error' || tool.isError) {
    const err = tool.output?.trim() || undefined
    return {
      state: 'dismissed',
      rows: emptyRows(),
      ...(err && !UNANSWERED_OUTPUT_RE.test(err) ? { errorText: err } : {}),
    }
  }

  if (tool.status === 'pending' || tool.status === 'running') {
    return { state: 'waiting', rows: emptyRows() }
  }

  const rawOutput = (tool.output ?? '').trim()
  if (!rawOutput || UNANSWERED_OUTPUT_RE.test(rawOutput)) {
    return { state: 'unanswered', rows: emptyRows() }
  }

  const jsonParsed = parseJsonAskOutput(rawOutput, questions)
  if (jsonParsed) {
    const rows = questions.map((q) => ({
      question: q,
      ...matchAnswerAgainstOptions(q, jsonParsed.answers.get(q.question) ?? ''),
    }))
    const hasAny = rows.some((r) => r.selected.length > 0 || Boolean(r.custom))
    return {
      state: jsonParsed.skipped || !hasAny ? 'unanswered' : 'answered',
      rows,
    }
  }

  const claudeAnswers = extractClaudeStyleAskAnswers(
    rawOutput,
    questions.map((q) => q.question),
  )
  if (claudeAnswers.size > 0) {
    const rows = questions.map((q) => ({
      question: q,
      ...matchAnswerAgainstOptions(q, claudeAnswers.get(q.question) ?? ''),
    }))
    return { state: 'answered', rows }
  }

  // Single-question plain answer fallback (e.g. `agy` `ask_question` returning selected option or text).
  if (questions.length === 1 && !rawOutput.includes('\n')) {
    const cleaned = rawOutput.replace(/^answer\s*:\s*/i, '').trim()
    if (cleaned) {
      return {
        state: 'answered',
        rows: [
          {
            question: questions[0]!,
            ...matchAnswerAgainstOptions(questions[0]!, cleaned),
          },
        ],
      }
    }
  }

  return null
}
