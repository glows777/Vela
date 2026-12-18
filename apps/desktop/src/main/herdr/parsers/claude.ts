import type {
  Message,
  MessageToolCall,
  ReplyBlock,
} from '../../../shared/bridge.ts'
import type { HerdrContextUsage } from '../../../shared/herdr.ts'
import {
  asRecord,
  buildContextUsage,
  extractTextContent,
  formatHcText,
  isOneMillionModel,
  readNonNegativeNumber,
  readPositiveNumber,
  readTimestamp,
  sanitizeInput,
  sanitizeText,
  sanitizeToolOutput,
} from './normalize.ts'
import type { EngineParseResult, IndexedLine } from './types.ts'

const SKIPPED_TYPES = new Set([
  'summary',
  'file-history-snapshot',
  'progress',
  'system',
  'queue-operation',
  'custom-title',
  'agent-name',
])

// biome-ignore lint/suspicious/noControlCharactersInRegex: strip ANSI escape codes from local-command-stdout
const ANSI_RE = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g
const LOCAL_STDOUT_RE =
  /<local-command-stdout>([\s\S]*?)<\/local-command-stdout>/gi
const SET_MODEL_RE = /\bSet model to\s+(?:`([^`]+)`|"([^"]+)"|([^\r\n]+))/i
const SET_EFFORT_RE =
  /\b(?:Set effort(?: level)? to|Effort(?: level)? set to)\s+(off|none|minimal|extra-low|low|medium|high|xhigh|max)\b/i

function trimTrailingSentence(text: string): string {
  const breakIdx = text.search(/\.(?:\s+(?=[A-Z])|\s*$)/)
  return (breakIdx >= 0 ? text.slice(0, breakIdx) : text).trim()
}

function extractClaudeSetModel(raw: string): string | null {
  const m = SET_MODEL_RE.exec(raw)
  if (!m) return null
  const quoted = (m[1] ?? m[2])?.trim()
  if (quoted) return quoted
  const rest = trimTrailingSentence(m[3] ?? '')
  if (!rest) return null
  const paren = /^(.+?)\s*\(([^()]+)\)\s*$/.exec(rest)
  if (paren) {
    const head = paren[1]!.trim()
    const inner = paren[2]!.trim()
    if (
      /^(?:default|opus|sonnet|haiku)$/i.test(head) &&
      /[/-]/.test(inner) &&
      !/\s/.test(inner)
    ) {
      return inner
    }
    return head
  }
  return rest
}

function parseClaudeLocalStdout(content: unknown): {
  model?: string
  effort?: string
} {
  const rawText = extractTextContent(content)
  if (!rawText.includes('<local-command-stdout>')) return {}
  let model: string | undefined
  let effort: string | undefined
  LOCAL_STDOUT_RE.lastIndex = 0
  for (
    let match = LOCAL_STDOUT_RE.exec(rawText);
    match;
    match = LOCAL_STDOUT_RE.exec(rawText)
  ) {
    const body = match[1]!.replace(ANSI_RE, '').trim()
    const nextModel = extractClaudeSetModel(body)
    if (nextModel) model = nextModel
    const effortMatch = SET_EFFORT_RE.exec(body)
    if (effortMatch?.[1]) effort = effortMatch[1].toLowerCase()
  }
  return { ...(model ? { model } : {}), ...(effort ? { effort } : {}) }
}

type ParsedEntry = {
  lineNumber: number
  type: string
  uuid: string | null
  parentUuid: string | null
  raw: Record<string, unknown>
}

type AssistantDraft = {
  message: Message
  blocks: ReplyBlock[]
  tools: MessageToolCall[]
  toolIds: Set<string>
  texts: string[]
  thinkings: string[]
}

function selectActiveBranch(entries: readonly ParsedEntry[]): ParsedEntry[] {
  const byUuid = new Map<string, ParsedEntry>()
  let hasParentLinks = false
  let leaf: ParsedEntry | undefined

  for (const entry of entries) {
    if (entry.uuid) byUuid.set(entry.uuid, entry)
    if (entry.parentUuid) hasParentLinks = true
    if (entry.uuid && (entry.type === 'user' || entry.type === 'assistant')) {
      leaf = entry
    }
  }

  if (!hasParentLinks || !leaf) return [...entries]

  const active = new Set<string>()
  let cursor: ParsedEntry | undefined = leaf
  while (cursor?.uuid && !active.has(cursor.uuid)) {
    active.add(cursor.uuid)
    cursor = cursor.parentUuid ? byUuid.get(cursor.parentUuid) : undefined
  }

  return entries.filter((entry) => !entry.uuid || active.has(entry.uuid))
}

function syncAssistantMessage(draft: AssistantDraft): void {
  draft.message.text = draft.texts.filter((t) => t.trim()).join('\n\n')
  const thinking = draft.thinkings.filter((t) => t.trim()).join('\n\n')
  if (thinking) draft.message.thinking = thinking
  if (draft.tools.length > 0) draft.message.tools = draft.tools
  if (draft.blocks.length > 0) draft.message.blocks = draft.blocks
}

function hasAssistantBody(draft: AssistantDraft): boolean {
  return Boolean(
    draft.message.text.trim() ||
      draft.message.thinking?.trim() ||
      draft.tools.length > 0,
  )
}

/** Parse Claude Code JSONL lines into Vela `Message` rows along the active `parentUuid` branch. */
export function parseClaudeTranscript(
  lines: readonly IndexedLine[],
  sessionId: string,
): EngineParseResult {
  const parsed: ParsedEntry[] = []
  for (const line of lines) {
    const trimmed = line.text.trim()
    if (!trimmed) continue
    let value: unknown
    try {
      value = JSON.parse(trimmed)
    } catch {
      continue
    }
    const raw = asRecord(value)
    if (!raw || raw.isSidechain === true) continue
    const type = typeof raw.type === 'string' ? raw.type : ''
    parsed.push({
      lineNumber: line.lineNumber,
      type,
      uuid: typeof raw.uuid === 'string' && raw.uuid ? raw.uuid : null,
      parentUuid:
        typeof raw.parentUuid === 'string' && raw.parentUuid
          ? raw.parentUuid
          : null,
      raw,
    })
  }

  const active = selectActiveBranch(parsed)
  const messages: Message[] = []
  const assistantByApiId = new Map<string, AssistantDraft>()
  const pendingTools = new Map<string, MessageToolCall>()
  let model: string | undefined
  let effort: string | undefined
  let permissionMode: string | undefined
  let contextUsage: HerdrContextUsage | undefined
  let sessionOneMillion = false

  const getOrCreateAssistant = (
    apiId: string | null,
    lineNumber: number,
    createdAt: string,
  ): AssistantDraft => {
    if (apiId) {
      const existing = assistantByApiId.get(apiId)
      if (existing) {
        if (createdAt) existing.message.createdAt = createdAt
        return existing
      }
    }
    const draft: AssistantDraft = {
      message: {
        id: apiId
          ? `claude:${sessionId}:${apiId}`
          : `claude:${sessionId}:L${lineNumber}`,
        sessionId,
        role: 'assistant',
        text: '',
        createdAt,
      },
      blocks: [],
      tools: [],
      toolIds: new Set(),
      texts: [],
      thinkings: [],
    }
    if (apiId) assistantByApiId.set(apiId, draft)
    messages.push(draft.message)
    return draft
  }

  for (const entry of active) {
    if (SKIPPED_TYPES.has(entry.type)) continue
    if (entry.type === 'permission-mode') {
      const modeVal =
        typeof entry.raw.permissionMode === 'string'
          ? entry.raw.permissionMode.trim()
          : typeof entry.raw.mode === 'string'
            ? entry.raw.mode.trim()
            : ''
      if (modeVal) permissionMode = modeVal
      continue
    }
    if (typeof entry.raw.effort === 'string' && entry.raw.effort.trim()) {
      effort = entry.raw.effort.trim().toLowerCase()
    }
    if (
      typeof entry.raw.permissionMode === 'string' &&
      entry.raw.permissionMode.trim()
    ) {
      permissionMode = entry.raw.permissionMode.trim()
    }
    const createdAt = readTimestamp(entry.raw.timestamp)
    const msg = asRecord(entry.raw.message)
    if (!msg) continue

    if (entry.type === 'assistant') {
      const rowModel =
        typeof msg.model === 'string' && msg.model.trim()
          ? msg.model.trim()
          : undefined
      if (rowModel) {
        model = rowModel
        if (isOneMillionModel(rowModel)) sessionOneMillion = true
      }
      const usage = asRecord(msg.usage)
      if (usage) {
        const input = readNonNegativeNumber(usage.input_tokens) ?? 0
        const cacheRead =
          readNonNegativeNumber(usage.cache_read_input_tokens) ?? 0
        const cacheCreate =
          readNonNegativeNumber(usage.cache_creation_input_tokens) ?? 0
        const used = input + cacheRead + cacheCreate
        if (used > 0) {
          const explicitMax = readPositiveNumber(usage.context_window)
          const activeModel = rowModel ?? model
          const is1m =
            sessionOneMillion ||
            isOneMillionModel(activeModel) ||
            used > 200_000
          const maxTokens = explicitMax ?? (is1m ? 1_000_000 : 200_000)
          contextUsage = buildContextUsage(used, maxTokens)
        }
      }
      const apiId = typeof msg.id === 'string' && msg.id ? msg.id : null
      const draft = getOrCreateAssistant(apiId, entry.lineNumber, createdAt)
      const content = msg.content

      if (typeof content === 'string') {
        const text = sanitizeText(content)
        if (text.trim()) {
          draft.texts.push(text)
          draft.blocks.push({ type: 'text', text })
        }
      } else if (Array.isArray(content)) {
        for (let idx = 0; idx < content.length; idx++) {
          const block = asRecord(content[idx])
          if (!block) continue
          if (block.type === 'thinking') {
            const rawThinking =
              typeof block.thinking === 'string'
                ? block.thinking
                : typeof block.text === 'string'
                  ? block.text
                  : ''
            const text = sanitizeText(rawThinking)
            if (text.trim()) {
              draft.thinkings.push(text)
              draft.blocks.push({ type: 'thinking', text })
            }
          } else if (block.type === 'text' && typeof block.text === 'string') {
            const text = sanitizeText(block.text)
            if (text.trim()) {
              draft.texts.push(text)
              draft.blocks.push({ type: 'text', text })
            }
          } else if (
            block.type === 'tool_use' &&
            typeof block.name === 'string' &&
            block.name
          ) {
            const id =
              typeof block.id === 'string' && block.id
                ? block.id
                : `claude:${sessionId}:L${entry.lineNumber}:t${idx}`
            if (draft.toolIds.has(id)) continue
            const call: MessageToolCall = {
              id,
              name: block.name,
              input: sanitizeInput(block.input),
              status: 'pending',
            }
            draft.toolIds.add(id)
            draft.tools.push(call)
            draft.blocks.push({ type: 'tool', id })
            pendingTools.set(id, call)
          }
        }
      }
      syncAssistantMessage(draft)
      continue
    }

    if (entry.type === 'user') {
      const cmdMeta = parseClaudeLocalStdout(msg.content)
      if (cmdMeta.model) {
        model = cmdMeta.model
        sessionOneMillion = isOneMillionModel(cmdMeta.model)
      }
      if (cmdMeta.effort) effort = cmdMeta.effort
      if (entry.raw.isMeta === true) continue
      const content = msg.content
      const textParts: string[] = []

      if (typeof content === 'string') {
        const cleaned = formatHcText(sanitizeText(content))
        if (cleaned.trim()) textParts.push(cleaned)
      } else if (Array.isArray(content)) {
        for (const item of content) {
          const block = asRecord(item)
          if (!block) continue
          if (block.type === 'tool_result') {
            const toolId =
              typeof block.tool_use_id === 'string' ? block.tool_use_id : ''
            const target = toolId ? pendingTools.get(toolId) : undefined
            if (!target) continue
            target.output = sanitizeToolOutput(
              extractTextContent(block.content),
            )
            target.isError = block.is_error === true
            target.status = target.isError ? 'error' : 'done'
            pendingTools.delete(toolId)
          } else if (block.type === 'text' && typeof block.text === 'string') {
            const cleaned = formatHcText(sanitizeText(block.text))
            if (cleaned.trim()) textParts.push(cleaned)
          }
        }
      }

      const text = textParts.join('\n\n')
      if (text.trim()) {
        messages.push({
          id: `claude:${sessionId}:L${entry.lineNumber}`,
          sessionId,
          role: 'user',
          text,
          createdAt,
        })
      }
    }
  }

  const draftSet = new Set(assistantByApiId.values())
  const emptyIds = new Set<string>()
  for (const draft of draftSet) {
    if (!hasAssistantBody(draft)) emptyIds.add(draft.message.id)
  }
  const filtered = messages.filter((message) => {
    if (emptyIds.has(message.id)) return false
    if (message.role === 'assistant') {
      return Boolean(
        message.text.trim() ||
          message.thinking?.trim() ||
          message.tools?.length,
      )
    }
    return true
  })

  return {
    messages: filtered,
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(permissionMode ? { permissionMode } : {}),
    ...(contextUsage ? { contextUsage } : {}),
  }
}
