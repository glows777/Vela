import type {
  Message,
  MessageToolCall,
  ReplyBlock,
} from '../../../shared/bridge.ts'
import type { HerdrContextUsage } from '../../../shared/herdr.ts'
import {
  asRecord,
  buildContextUsage,
  formatHcText,
  inferKnownContextWindow,
  parseIndexedLineRecord,
  readNonNegativeNumber,
  readPositiveNumber,
  readTimestamp,
  sanitizeInput,
  sanitizeText,
  sanitizeToolOutput,
} from './normalize.ts'
import type { EngineParseResult, IndexedLine } from './types.ts'

const USER_REQUEST_OPEN = '<USER_REQUEST>'
const USER_REQUEST_CLOSE = '</USER_REQUEST>'
const METADATA_BLOCK_RE =
  /<(ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)>[\s\S]*?<\/\1>/g

type AgyUsageSource = {
  record: Record<string, unknown>
  topLevel: boolean
}

type ParsedAgyStep = {
  lineNumber: number
  stepIndex: number | null
  type: string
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
  const rec = asRecord(rawArgs)
  if (!rec) return sanitizeInput(rawArgs)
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

const CLAUDE_MODEL_RE = /(?:^|\/)claude-/i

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
  const inputSum = input + cacheRead + cacheWrite
  const used =
    inputSum > 0
      ? inputSum
      : (readPositiveNumber(usage.total_tokens) ??
        readPositiveNumber(usage.totalTokens) ??
        0)
  if (used <= 0) return undefined
  const explicitMax =
    readPositiveNumber(usage.context_window) ??
    readPositiveNumber(usage.contextWindow) ??
    (!source.topLevel ? readPositiveNumber(usage.max_tokens) : null)
  let maxTokens = explicitMax ?? inferKnownContextWindow(model)
  if (
    explicitMax === null &&
    maxTokens === 200_000 &&
    used > 200_000 &&
    model &&
    CLAUDE_MODEL_RE.test(model.trim())
  ) {
    maxTokens = 1_000_000
  }
  return buildContextUsage(used, maxTokens)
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
    if (typeof raw.status === 'string' && raw.status !== 'DONE') continue

    const type = raw.type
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

    if (stepIndex !== null) {
      // `agy` appends rewound steps reusing an earlier `step_index` without truncating
      // the file; discard all retained steps at or after `stepIndex` (including when a
      // paginated tail rewinds past `firstLine`).
      let cut = steps.length
      for (let idx = steps.length - 1; idx >= 0; idx--) {
        const prevIndex = steps[idx]!.stepIndex
        if (prevIndex === null) continue
        if (prevIndex < stepIndex) break
        cut = idx
      }
      if (cut < steps.length) {
        steps.length = cut
      }
    }
    steps.push(step)
  }

  const messages: Message[] = []
  let model: string | undefined
  let contextUsage: HerdrContextUsage | undefined
  let pendingBatch: PendingBatch | null = null

  const emitStandaloneToolOutput = (item: PendingGeneric): void => {
    if (!item.content.trim()) return
    const id = `agy:${sessionId}:L${item.lineNumber}:out`
    const call: MessageToolCall = {
      id,
      name: 'Tool output',
      output: sanitizeToolOutput(item.content),
      status: 'done',
    }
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

  const flushBatch = (): void => {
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
        calls[idx]!.output = sanitizeToolOutput(generics[idx]!.content)
        calls[idx]!.status = 'done'
      }
      return
    }

    const byId = new Map(calls.map((call) => [call.id, call]))
    for (const item of generics) {
      const matched = item.toolCallId ? byId.get(item.toolCallId) : undefined
      if (matched) {
        matched.output = sanitizeToolOutput(item.content)
        matched.status = 'done'
      } else {
        emitStandaloneToolOutput(item)
      }
    }
  }

  for (const step of steps) {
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
        content: step.content,
        toolCallId: step.toolCallId,
        createdAt: step.createdAt,
      })
      continue
    }

    flushBatch()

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
      emitStandaloneToolOutput({
        lineNumber: step.lineNumber,
        stepIndex: step.stepIndex,
        content: step.content,
        toolCallId: step.toolCallId,
        createdAt: step.createdAt,
      })
      continue
    }

    if (step.type !== 'PLANNER_RESPONSE') continue
    if (step.model) model = step.model

    const thinking = sanitizeText(step.thinking)
    const text = sanitizeText(step.content)
    const tools: MessageToolCall[] = []
    const blocks: ReplyBlock[] = []

    if (thinking.trim()) blocks.push({ type: 'thinking', text: thinking })
    for (let idx = 0; idx < step.toolCalls.length; idx++) {
      const call = asRecord(step.toolCalls[idx])
      if (!call || typeof call.name !== 'string' || !call.name) continue
      const id =
        typeof call.id === 'string' && call.id
          ? call.id
          : `agy:${sessionId}:s${step.stepIndex ?? step.lineNumber}:t${idx}`
      tools.push({
        id,
        name: call.name,
        input: unwrapAgyArgs(call.args),
        status: 'pending',
      })
    }

    if (text.trim() && tools.length > 0) {
      blocks.push({ type: 'text', text, commentary: true })
    }
    for (const tool of tools) {
      blocks.push({ type: 'tool', id: tool.id })
    }
    if (text.trim() && tools.length === 0) {
      blocks.push({ type: 'text', text })
    }

    if (thinking.trim() || text.trim() || tools.length > 0) {
      messages.push({
        id: `agy:${sessionId}:L${step.lineNumber}`,
        sessionId,
        role: 'assistant',
        text: text.trim() ? text : '',
        ...(thinking.trim() ? { thinking } : {}),
        ...(tools.length > 0 ? { tools } : {}),
        ...(blocks.length > 0 ? { blocks } : {}),
        createdAt: step.createdAt,
      })
      if (tools.length > 0) {
        pendingBatch = {
          plannerStepIndex: step.stepIndex,
          calls: tools,
          generics: [],
        }
      }
    }
  }

  flushBatch()

  return {
    messages,
    ...(model ? { model } : {}),
    ...(contextUsage ? { contextUsage } : {}),
    ...(truncatedContentLines.length > 0 ? { truncatedContentLines } : {}),
  }
}
