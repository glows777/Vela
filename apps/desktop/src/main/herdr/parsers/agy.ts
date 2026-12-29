import type { Message, MessageToolCall } from '../../../shared/bridge.ts'
import type { HerdrContextUsage } from '../../../shared/herdr.ts'
import {
  asRecord,
  formatHcText,
  parseIndexedLineRecord,
  readNonNegativeNumber,
  readPositiveNumber,
  readTimestamp,
  sanitizeInput,
  sanitizeText,
  sanitizeToolOutput,
} from './normalize.ts'
import {
  appendAssistantText,
  appendAssistantThinking,
  appendAssistantToolCall,
  computeAdditiveContextUsage,
  createAssistantDraft,
  hasAssistantBody,
  pruneRewoundStepsByIndex,
  syncAssistantDraft,
} from './turn-reducer.ts'
import type { EngineParseResult, IndexedLine } from './types.ts'

const USER_REQUEST_OPEN = '<USER_REQUEST>'
const USER_REQUEST_CLOSE = '</USER_REQUEST>'
const METADATA_BLOCK_RE =
  /<(ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)>[\s\S]*?<\/\1>/g
const AGY_RESULT_HEAD_RE =
  /^(?:(?:Created At|Completed At|Duration): [^\r\n]*\r?\n)+(?:\r?\n)?/
const AGY_ANSWER_LINE_RE = /^A(\d+):\s?(.*)$/

type AgyUsageSource = {
  record: Record<string, unknown>
  topLevel: boolean
}

type GenericStatus = 'done' | 'running' | 'error'

type ParsedAgyStep = {
  lineNumber: number
  stepIndex: number | null
  type: string
  genericStatus: GenericStatus
  content: string
  thinking: string
  model: string | null
  createdAt: string
  toolCalls: unknown[]
  toolCallId: string | null
  truncatedContent: boolean
  rawUsage?: AgyUsageSource
}

type PendingGeneric = {
  lineNumber: number
  stepIndex: number | null
  genericStatus: GenericStatus
  content: string
  toolCallId: string | null
  createdAt: string
}

type PendingBatch = {
  plannerStepIndex: number | null
  calls: MessageToolCall[]
  generics: PendingGeneric[]
}

/** Strip `<USER_REQUEST>` wrapper and trailing metadata blocks from `agy` `USER_INPUT`. */
export function stripAgyUserEnvelope(raw: string): string {
  const trimmed = raw.trimStart()
  let inner = raw
  if (trimmed.startsWith(USER_REQUEST_OPEN)) {
    const end = trimmed.lastIndexOf(USER_REQUEST_CLOSE)
    if (end >= 0) {
      inner = trimmed
        .slice(USER_REQUEST_OPEN.length, end)
        .replace(/^\r?\n|\r?\n$/g, '')
    }
  }
  return inner.replace(METADATA_BLOCK_RE, '').trim()
}

function unwrapAgyArgs(rawArgs: unknown): unknown {
  let candidate = rawArgs
  if (typeof rawArgs === 'string') {
    try {
      const parsed: unknown = JSON.parse(rawArgs)
      if (asRecord(parsed)) candidate = parsed
    } catch {
      return sanitizeText(rawArgs)
    }
  }
  const rec = asRecord(candidate)
  if (!rec) return sanitizeInput(candidate)
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(rec)) {
    if (typeof value === 'string') {
      try {
        out[key] = sanitizeInput(JSON.parse(value))
      } catch {
        out[key] = sanitizeText(value)
      }
    } else {
      out[key] = sanitizeInput(value)
    }
  }
  return out
}

function normalizeAgyAskQuestionInput(input: unknown): unknown {
  const rec = asRecord(input)
  if (!rec || !Array.isArray(rec.questions)) return input
  const questions: Record<string, unknown>[] = []
  for (const rawQ of rec.questions) {
    const q = asRecord(rawQ)
    if (!q || typeof q.question !== 'string') continue
    const rawOpts = Array.isArray(q.options) ? q.options : []
    const options: Record<string, unknown>[] = []
    for (const rawOpt of rawOpts) {
      if (typeof rawOpt === 'string') {
        options.push({ label: rawOpt })
        continue
      }
      const optRec = asRecord(rawOpt)
      if (!optRec) continue
      const label =
        typeof optRec.label === 'string'
          ? optRec.label
          : optRec.label !== undefined && optRec.label !== null
            ? String(optRec.label)
            : ''
      options.push({ ...optRec, label })
    }
    const multiSelect = q.multiSelect === true || q.is_multi_select === true
    questions.push({
      ...q,
      question: q.question,
      options,
      multiSelect,
    })
  }
  return { ...rec, questions }
}

function formatAgyAskQuestionResult(
  rawContent: string,
  input: unknown,
): string {
  const stripped = rawContent.replace(AGY_RESULT_HEAD_RE, '').trim()
  const rec = asRecord(input)
  const questions = Array.isArray(rec?.questions) ? rec.questions : []
  const pairs: string[] = []
  let seenAnswerLine = false

  for (const line of stripped.split(/\r?\n/)) {
    const match = AGY_ANSWER_LINE_RE.exec(line)
    if (!match) continue
    seenAnswerLine = true
    const idx = Number.parseInt(match[1]!, 10)
    const q =
      idx >= 1 && idx <= questions.length ? asRecord(questions[idx - 1]) : null
    const text = typeof q?.question === 'string' ? q.question : null
    const answer = match[2]!.trim()
    if (!text || !answer || answer === 'User Skipped') continue
    pairs.push(`"${text}"="${answer}"`)
  }

  if (!seenAnswerLine) return stripped
  if (pairs.length === 0) return 'The user did not answer the questions.'
  return `Your questions have been answered: ${pairs.join(', ')}. You can now continue with these answers in mind.`
}

function formatAgyToolOutput(
  call: MessageToolCall,
  rawContent: string,
): string {
  const formatted =
    call.name === 'ask_question'
      ? formatAgyAskQuestionResult(rawContent, call.input)
      : rawContent
  return sanitizeToolOutput(formatted)
}

function hasTruncatedContent(entry: Record<string, unknown>): boolean {
  return (
    Array.isArray(entry.truncated_fields) &&
    entry.truncated_fields.includes('content')
  )
}

const AGY_TOKEN_KEYS = [
  'input_tokens',
  'prompt_tokens',
  'inputTokens',
  'promptTokens',
  'cache_read_tokens',
  'cache_read_input_tokens',
  'cacheRead',
  'cache_creation_tokens',
  'cache_creation_input_tokens',
  'cacheWrite',
  'total_tokens',
  'totalTokens',
] as const

function hasAgyTokenField(rec: Record<string, unknown>): boolean {
  return AGY_TOKEN_KEYS.some((key) => readNonNegativeNumber(rec[key]) !== null)
}

function readAgyUsageRecord(
  raw: Record<string, unknown>,
): AgyUsageSource | undefined {
  const meta = asRecord(raw.metadata)
  const nested = [
    asRecord(raw.usage),
    asRecord(raw.token_usage),
    asRecord(meta?.usage),
    asRecord(meta?.token_usage),
  ].find((rec): rec is Record<string, unknown> =>
    Boolean(rec && hasAgyTokenField(rec)),
  )
  if (nested) return { record: nested, topLevel: false }
  return hasAgyTokenField(raw) ? { record: raw, topLevel: true } : undefined
}

function buildAgyUsage(
  source: AgyUsageSource,
  model?: string,
): HerdrContextUsage | undefined {
  const usage = source.record
  const input =
    readNonNegativeNumber(usage.input_tokens) ??
    readNonNegativeNumber(usage.prompt_tokens) ??
    readNonNegativeNumber(usage.inputTokens) ??
    readNonNegativeNumber(usage.promptTokens) ??
    0
  // Only add Anthropic/AGY-style additive cache fields; OpenAI/Gemini `cached_input_tokens`
  // is already a subset of `input_tokens`/`prompt_tokens`.
  const cacheRead =
    readNonNegativeNumber(usage.cache_read_input_tokens) ??
    readNonNegativeNumber(usage.cache_read_tokens) ??
    readNonNegativeNumber(usage.cacheRead) ??
    0
  const cacheWrite =
    readNonNegativeNumber(usage.cache_creation_input_tokens) ??
    readNonNegativeNumber(usage.cache_creation_tokens) ??
    readNonNegativeNumber(usage.cacheWrite) ??
    0
  const fallbackTotal =
    readPositiveNumber(usage.total_tokens) ??
    readPositiveNumber(usage.totalTokens) ??
    0
  const explicitMax =
    readPositiveNumber(usage.context_window) ??
    readPositiveNumber(usage.contextWindow) ??
    (!source.topLevel ? readPositiveNumber(usage.max_tokens) : null)
  return computeAdditiveContextUsage({
    input,
    cacheRead,
    cacheWrite,
    fallbackTotal,
    explicitMax,
    model,
    promoteClaudeToOneMillion: true,
  })
}

/**
 * Parse Antigravity CLI (`agy`) `transcript.jsonl` lines without touching `.db` files.
 * Reports 1-based line numbers where `USER_INPUT` or `PLANNER_RESPONSE` has truncated
 * `content` so callers can hydrate those exact lines from `transcript_full.jsonl`.
 */
export function parseAgyTranscript(
  lines: readonly IndexedLine[],
  sessionId: string,
): EngineParseResult {
  const steps: ParsedAgyStep[] = []
  const truncatedContentLines: number[] = []

  for (const line of lines) {
    const raw = parseIndexedLineRecord(line)
    if (!raw || typeof raw.type !== 'string') continue
    const type = raw.type
    const genericStatus: GenericStatus =
      type === 'GENERIC' && raw.status === 'RUNNING'
        ? 'running'
        : type === 'GENERIC' && raw.status === 'ERROR'
          ? 'error'
          : 'done'
    if (
      typeof raw.status === 'string' &&
      raw.status !== 'DONE' &&
      genericStatus === 'done'
    ) {
      continue
    }

    const truncatedContent =
      (type === 'PLANNER_RESPONSE' || type === 'USER_INPUT') &&
      hasTruncatedContent(raw)

    const stepIndex =
      typeof raw.step_index === 'number' && Number.isSafeInteger(raw.step_index)
        ? raw.step_index
        : null
    const stepModel =
      typeof raw.model === 'string' && raw.model.trim()
        ? raw.model.trim()
        : null
    const rawUsage =
      type === 'PLANNER_RESPONSE' ? readAgyUsageRecord(raw) : undefined
    const step: ParsedAgyStep = {
      lineNumber: line.lineNumber,
      stepIndex,
      type,
      genericStatus,
      content: typeof raw.content === 'string' ? raw.content : '',
      thinking: typeof raw.thinking === 'string' ? raw.thinking : '',
      model: stepModel,
      createdAt: readTimestamp(raw.created_at),
      toolCalls: Array.isArray(raw.tool_calls) ? raw.tool_calls : [],
      toolCallId:
        typeof raw.tool_call_id === 'string' && raw.tool_call_id
          ? raw.tool_call_id
          : null,
      truncatedContent,
      ...(rawUsage ? { rawUsage } : {}),
    }

    // `agy` appends rewound steps reusing an earlier `step_index` without truncating
    // the file; discard all retained steps at or after `stepIndex` (including when a
    // paginated tail rewinds past `firstLine`).
    pruneRewoundStepsByIndex(steps, stepIndex, (item) => item.stepIndex)
    steps.push(step)
  }

  const messages: Message[] = []
  let model: string | undefined
  let contextUsage: HerdrContextUsage | undefined
  let pendingBatch: PendingBatch | null = null

  const applyGenericStatus = (
    call: MessageToolCall,
    item: PendingGeneric,
    settled: boolean,
  ): void => {
    if (item.genericStatus === 'error') {
      call.status = 'error'
      call.isError = true
    } else {
      call.status =
        !settled && item.genericStatus === 'running' ? 'running' : 'done'
    }
  }

  const emitStandaloneToolOutput = (
    item: PendingGeneric,
    settled: boolean,
  ): void => {
    if (!item.content.trim()) return
    const id = `agy:${sessionId}:L${item.lineNumber}:out`
    const call: MessageToolCall = {
      id,
      name: 'Tool output',
      output: sanitizeToolOutput(item.content),
      status: 'done',
    }
    applyGenericStatus(call, item, settled)
    messages.push({
      id: `agy:${sessionId}:L${item.lineNumber}`,
      sessionId,
      role: 'assistant',
      text: '',
      tools: [call],
      blocks: [{ type: 'tool', id }],
      createdAt: item.createdAt,
    })
  }

  const flushBatch = (settled: boolean): void => {
    const batch = pendingBatch
    pendingBatch = null
    if (!batch || batch.generics.length === 0) return

    const { plannerStepIndex, calls, generics } = batch
    const exactSequential =
      plannerStepIndex !== null &&
      generics.length === calls.length &&
      generics.every(
        (item, idx) => item.stepIndex === plannerStepIndex + 1 + idx,
      )
    const exactUnindexed =
      plannerStepIndex === null &&
      generics.length === calls.length &&
      generics.every((item) => item.stepIndex === null)

    if (exactSequential || exactUnindexed) {
      for (let idx = 0; idx < calls.length; idx++) {
        const item = generics[idx]!
        calls[idx]!.output = formatAgyToolOutput(calls[idx]!, item.content)
        applyGenericStatus(
          calls[idx]!,
          item,
          settled || idx < generics.length - 1,
        )
      }
      return
    }

    const byId = new Map(calls.map((call) => [call.id, call]))
    for (let idx = 0; idx < generics.length; idx++) {
      const item = generics[idx]!
      const itemSettled = settled || idx < generics.length - 1
      const matched = item.toolCallId ? byId.get(item.toolCallId) : undefined
      if (matched) {
        matched.output = formatAgyToolOutput(matched, item.content)
        applyGenericStatus(matched, item, itemSettled)
      } else {
        emitStandaloneToolOutput(item, itemSettled)
      }
    }
  }

  for (let stepIdx = 0; stepIdx < steps.length; stepIdx++) {
    const step = steps[stepIdx]!
    if (step.model) model = step.model
    if (step.rawUsage) {
      const nextUsage = buildAgyUsage(step.rawUsage, step.model ?? model)
      if (nextUsage) contextUsage = nextUsage
    }
    if (step.truncatedContent) {
      truncatedContentLines.push(step.lineNumber)
    }
    if (step.type === 'GENERIC' && pendingBatch !== null) {
      pendingBatch.generics.push({
        lineNumber: step.lineNumber,
        stepIndex: step.stepIndex,
        genericStatus: step.genericStatus,
        content: step.content,
        toolCallId: step.toolCallId,
        createdAt: step.createdAt,
      })
      continue
    }

    flushBatch(true)

    if (step.type === 'USER_INPUT') {
      const text = formatHcText(
        sanitizeText(stripAgyUserEnvelope(step.content)),
      )
      if (!text.trim()) continue
      messages.push({
        id: `agy:${sessionId}:L${step.lineNumber}`,
        sessionId,
        role: 'user',
        text,
        createdAt: step.createdAt,
      })
      continue
    }

    if (step.type === 'GENERIC') {
      emitStandaloneToolOutput(
        {
          lineNumber: step.lineNumber,
          stepIndex: step.stepIndex,
          genericStatus: step.genericStatus,
          content: step.content,
          toolCallId: step.toolCallId,
          createdAt: step.createdAt,
        },
        stepIdx < steps.length - 1,
      )
      continue
    }

    if (step.type !== 'PLANNER_RESPONSE') continue
    if (step.model) model = step.model

    const draft = createAssistantDraft(
      `agy:${sessionId}:L${step.lineNumber}`,
      sessionId,
      step.createdAt,
    )
    const thinking = sanitizeText(step.thinking)
    const text = sanitizeText(step.content)
    const parsedTools: MessageToolCall[] = []

    appendAssistantThinking(draft, thinking)
    for (let idx = 0; idx < step.toolCalls.length; idx++) {
      const call = asRecord(step.toolCalls[idx])
      if (!call || typeof call.name !== 'string' || !call.name) continue
      const id =
        typeof call.id === 'string' && call.id
          ? call.id
          : `agy:${sessionId}:s${step.stepIndex ?? step.lineNumber}:t${idx}`
      const unwrapped = unwrapAgyArgs(call.args)
      parsedTools.push({
        id,
        name: call.name,
        input:
          call.name === 'ask_question'
            ? normalizeAgyAskQuestionInput(unwrapped)
            : unwrapped,
        status: 'pending',
      })
    }

    if (parsedTools.length > 0) {
      appendAssistantText(draft, text, { commentary: true })
      for (const tool of parsedTools) {
        appendAssistantToolCall(draft, tool)
      }
    } else {
      appendAssistantText(draft, text)
    }
    syncAssistantDraft(draft)

    if (hasAssistantBody(draft)) {
      messages.push(draft.message)
      if (draft.tools.length > 0) {
        pendingBatch = {
          plannerStepIndex: step.stepIndex,
          calls: draft.tools,
          generics: [],
        }
      }
    }
  }

  flushBatch(false)

  return {
    messages,
    ...(model ? { model } : {}),
    ...(contextUsage ? { contextUsage } : {}),
    ...(truncatedContentLines.length > 0 ? { truncatedContentLines } : {}),
  }
}
