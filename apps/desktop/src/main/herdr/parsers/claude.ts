import type {
  Message,
  MessageToolCall,
  ReplyBlock,
} from '../../../shared/bridge.ts'
import type { HerdrContextUsage } from '../../../shared/herdr.ts'
import { extractClaudeSetModelTarget } from '../adapters/claude/fallback-picker.ts'
import { stripAnsi } from '../ansi.ts'
import {
  asRecord,
  buildContextUsage,
  extractTextContent,
  formatHcText,
  isOneMillionModel,
  parseIndexedLineRecord,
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

const LOCAL_STDOUT_RE =
  /<local-command-stdout>([\s\S]*?)<\/local-command-stdout>/gi
const SET_MODEL_RE = /\bSet model to\s+(?:`([^`]+)`|"([^"]+)"|([^\r\n]+))/i
const SET_EFFORT_RE =
  /\b(?:Set effort(?: level)? to|Effort(?: level)? set to)\s+(off|none|minimal|extra-low|low|medium|high|xhigh|max)\b/i
const AGENT_ID_TEXT_RE = /\bagentId\s*[:=]\s*([A-Za-z0-9_-]{1,128})/i
const TASK_TOOL_USE_ID_RE =
  /<tool-use-id>\s*([A-Za-z0-9_-]{1,128})\s*<\/tool-use-id>/
const TASK_ID_RE = /<task-id>\s*([A-Za-z0-9_-]{1,64})\s*<\/task-id>/
const TASK_STATUS_RE = /<status>\s*([^<\n]+?)\s*<\/status>/i
const TASK_SUMMARY_RE =
  /<task-notification>[\s\S]*?<summary>([\s\S]*?)<\/summary>/
const TASK_RESULT_RE = /<task-notification>[\s\S]*?<result>([\s\S]*?)<\/result>/
const TASK_OUTPUT_FILE_RE = /<output-file>\s*([^<\n]+?)\s*<\/output-file>/

function unescapeSimpleXml(text: string): string {
  return text
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&amp;', '&')
}

function isClaudeSubagentNotification(
  summary: string,
  outputFile: string,
): boolean {
  if (summary.startsWith('Agent ') || summary.startsWith('Subagent ')) {
    return true
  }
  return outputFile.replaceAll('\\', '/').includes('/subagents/')
}

type RunningClaudeBgTool = {
  call: MessageToolCall
  agentId: string
}

function settleClaudeTaskNotification(
  joinedText: string,
  runningBg: Map<string, RunningClaudeBgTool>,
  runningBgOrder: string[],
): void {
  if (!joinedText.includes('<task-notification>') || runningBg.size === 0) {
    return
  }
  const notifToolUseId = TASK_TOOL_USE_ID_RE.exec(joinedText)?.[1] ?? ''
  const notifTaskId = TASK_ID_RE.exec(joinedText)?.[1] ?? ''
  const notifStatus = (TASK_STATUS_RE.exec(joinedText)?.[1] ?? '')
    .trim()
    .toLowerCase()
  const notifSummary = unescapeSimpleXml(
    TASK_SUMMARY_RE.exec(joinedText)?.[1] ?? '',
  ).trim()
  const notifResult = unescapeSimpleXml(
    TASK_RESULT_RE.exec(joinedText)?.[1] ?? '',
  ).trim()
  const notifOut = TASK_OUTPUT_FILE_RE.exec(joinedText)?.[1] ?? ''

  let matchedKey: string | undefined
  if (notifToolUseId && runningBg.has(notifToolUseId)) {
    matchedKey = notifToolUseId
  }
  if (!matchedKey && notifTaskId) {
    for (const key of runningBgOrder) {
      const entry = runningBg.get(key)
      if (
        entry &&
        (entry.agentId === notifTaskId || entry.call.id === notifTaskId)
      ) {
        matchedKey = key
        break
      }
    }
  }
  if (
    !matchedKey &&
    !notifToolUseId &&
    isClaudeSubagentNotification(notifSummary, notifOut)
  ) {
    for (const key of runningBgOrder) {
      const entry = runningBg.get(key)
      if (entry && !entry.agentId) {
        matchedKey = key
        break
      }
    }
  }
  if (!matchedKey) return
  const entry = runningBg.get(matchedKey)
  runningBg.delete(matchedKey)
  const idx = runningBgOrder.indexOf(matchedKey)
  if (idx >= 0) runningBgOrder.splice(idx, 1)
  if (!entry) return

  const failed = notifStatus === 'failed' || notifStatus === 'error'
  entry.call.isError = failed
  entry.call.status = failed ? 'error' : 'done'
  const detail = notifResult || notifSummary
  if (detail) {
    entry.call.output = sanitizeToolOutput(detail)
  }
}

function extractClaudeSetModel(raw: string): string | null {
  const m = SET_MODEL_RE.exec(raw)
  return m ? extractClaudeSetModelTarget(m) : null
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
    const body = stripAnsi(match[1]!, 'basic').trim()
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
  hasParentField: boolean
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

function extractToolUseIds(raw: Record<string, unknown>): string[] {
  const msg = asRecord(raw.message)
  const content = msg?.content
  if (!Array.isArray(content)) return []
  const ids: string[] = []
  for (const item of content) {
    const block = asRecord(item)
    if (
      block?.type === 'tool_use' &&
      typeof block.id === 'string' &&
      block.id
    ) {
      ids.push(block.id)
    }
  }
  return ids
}

function extractPureToolResultIds(raw: Record<string, unknown>): string[] {
  const msg = asRecord(raw.message)
  const content = msg?.content
  if (!Array.isArray(content) || content.length === 0) return []
  const ids: string[] = []
  for (const item of content) {
    const block = asRecord(item)
    if (
      block?.type !== 'tool_result' ||
      typeof block.tool_use_id !== 'string' ||
      !block.tool_use_id
    ) {
      return []
    }
    ids.push(block.tool_use_id)
  }
  return ids
}

function selectActiveBranch(entries: readonly ParsedEntry[]): ParsedEntry[] {
  const byUuid = new Map<string, ParsedEntry>()
  let hasParentLinks = false
  let leaf: ParsedEntry | undefined

  for (const entry of entries) {
    if (entry.uuid) byUuid.set(entry.uuid, entry)
    if (entry.parentUuid || (entry.uuid && entry.hasParentField)) {
      hasParentLinks = true
    }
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

  // Retain sibling pure-tool_result receipts for parallel tool_use calls on the active branch.
  // Claude Code links earlier parallel tool_results to their own tool_use UUID while continuing
  // the main parentUuid chain from the final parallel tool_result.
  const activeToolUseIds = new Set<string>()
  const activeMatchedToolResultIds = new Set<string>()
  for (const entry of entries) {
    if (!entry.uuid || !active.has(entry.uuid)) continue
    if (entry.type === 'assistant') {
      for (const id of extractToolUseIds(entry.raw)) activeToolUseIds.add(id)
    } else if (entry.type === 'user') {
      const msg = asRecord(entry.raw.message)
      const content = msg?.content
      if (!Array.isArray(content)) continue
      for (const item of content) {
        const block = asRecord(item)
        if (
          block?.type === 'tool_result' &&
          typeof block.tool_use_id === 'string' &&
          block.tool_use_id
        ) {
          activeMatchedToolResultIds.add(block.tool_use_id)
        }
      }
    }
  }
  if (activeToolUseIds.size > 0) {
    let added = true
    while (added) {
      added = false
      for (const entry of entries) {
        if (
          entry.type !== 'user' ||
          !entry.uuid ||
          active.has(entry.uuid) ||
          !entry.parentUuid ||
          !active.has(entry.parentUuid)
        ) {
          continue
        }
        const resultIds = extractPureToolResultIds(entry.raw)
        if (
          resultIds.length > 0 &&
          resultIds.every(
            (id) =>
              activeToolUseIds.has(id) && !activeMatchedToolResultIds.has(id),
          )
        ) {
          active.add(entry.uuid)
          for (const id of resultIds) activeMatchedToolResultIds.add(id)
          added = true
        }
      }
    }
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
  options?: { includeSidechain?: boolean },
): EngineParseResult {
  const includeSidechain = options?.includeSidechain === true
  const parsed: ParsedEntry[] = []
  for (const line of lines) {
    const raw = parseIndexedLineRecord(line)
    if (!raw || (!includeSidechain && raw.isSidechain === true)) continue
    const type = typeof raw.type === 'string' ? raw.type : ''
    parsed.push({
      lineNumber: line.lineNumber,
      type,
      uuid: typeof raw.uuid === 'string' && raw.uuid ? raw.uuid : null,
      parentUuid:
        typeof raw.parentUuid === 'string' && raw.parentUuid
          ? raw.parentUuid
          : null,
      hasParentField: Object.hasOwn(raw, 'parentUuid'),
      raw,
    })
  }

  const active = selectActiveBranch(parsed)
  const messages: Message[] = []
  const assistantByApiId = new Map<string, AssistantDraft>()
  const pendingTools = new Map<string, MessageToolCall>()
  const backgroundIntentIds = new Set<string>()
  const runningBgTools = new Map<string, RunningClaudeBgTool>()
  const runningBgOrder: string[] = []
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
    if (entry.type === 'attachment') {
      const attachment = asRecord(entry.raw.attachment)
      if (attachment?.type === 'queued_command') {
        const promptText = extractTextContent(attachment.prompt)
        if (promptText) {
          settleClaudeTaskNotification(
            promptText,
            runningBgTools,
            runningBgOrder,
          )
        }
      }
      continue
    }
    const createdAt = readTimestamp(entry.raw.timestamp)
    const msg = asRecord(entry.raw.message)
    if (!msg) continue

    if (entry.type === 'assistant') {
      const rawModel =
        typeof msg.model === 'string' && msg.model.trim()
          ? msg.model.trim()
          : undefined
      const rowModel =
        rawModel && rawModel.toLowerCase() !== '<synthetic>'
          ? rawModel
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
            if (block.name === 'Agent' || block.name === 'Task') {
              const inRec = asRecord(block.input)
              if (
                inRec?.run_in_background === true ||
                inRec?.background === true
              ) {
                call.background = true
                backgroundIntentIds.add(id)
              }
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
      const rawNotificationTexts: string[] = []
      const toolUseResult = asRecord(entry.raw.toolUseResult)
      const trStatus =
        typeof toolUseResult?.status === 'string' ? toolUseResult.status : ''
      const trAsync =
        toolUseResult?.isAsync === true || trStatus === 'async_launched'

      if (typeof content === 'string') {
        if (content.includes('<task-notification>')) {
          rawNotificationTexts.push(content)
        }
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
            const rawOutput = extractTextContent(block.content)
            target.output = sanitizeToolOutput(rawOutput)
            target.isError = block.is_error === true
            const isAsyncSubagent =
              !target.isError &&
              (target.name === 'Agent' || target.name === 'Task') &&
              (trAsync || backgroundIntentIds.has(toolId))
            if (isAsyncSubagent) {
              target.background = true
              target.status = 'running'
              const agentId =
                AGENT_ID_TEXT_RE.exec(rawOutput)?.[1]?.trim() ||
                (typeof toolUseResult?.agentId === 'string' &&
                  toolUseResult.agentId.trim()) ||
                ''
              if (!runningBgTools.has(toolId)) runningBgOrder.push(toolId)
              runningBgTools.set(toolId, { call: target, agentId })
            } else {
              target.status = target.isError ? 'error' : 'done'
            }
            pendingTools.delete(toolId)
          } else if (block.type === 'text' && typeof block.text === 'string') {
            if (block.text.includes('<task-notification>')) {
              rawNotificationTexts.push(block.text)
            }
            const cleaned = formatHcText(sanitizeText(block.text))
            if (cleaned.trim()) textParts.push(cleaned)
          }
        }
      }

      if (rawNotificationTexts.length > 0) {
        settleClaudeTaskNotification(
          rawNotificationTexts.join('\n'),
          runningBgTools,
          runningBgOrder,
        )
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
