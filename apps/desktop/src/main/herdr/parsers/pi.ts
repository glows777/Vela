import type { Message, MessageToolCall } from '../../../shared/bridge.ts'
import type { HerdrContextUsage } from '../../../shared/herdr.ts'
import {
  asRecord,
  extractTextContent,
  formatHcText,
  parseIndexedLineRecord,
  readNonNegativeNumber,
  readPositiveNumber,
  readTimestamp,
  sanitizeInput,
  sanitizeText,
} from './normalize.ts'
import {
  appendAssistantText,
  appendAssistantThinking,
  appendAssistantToolCall,
  computeAdditiveContextUsage,
  createAssistantDraft,
  hasAssistantBody,
  PendingToolTracker,
  syncAssistantDraft,
  walkActiveParentChain,
} from './turn-reducer.ts'
import type { EngineParseResult, IndexedLine } from './types.ts'

type ParsedPiEntry = {
  lineNumber: number
  id: string | null
  parentId: string | null
  type: string
  raw: Record<string, unknown>
}

function isPiSubagentRecordEntry(entry: ParsedPiEntry): boolean {
  return entry.type === 'custom' && entry.raw.customType === 'subagents:record'
}

function walkActiveBranch(entries: readonly ParsedPiEntry[]): ParsedPiEntry[] {
  const nonSession = entries.filter((entry) => entry.type !== 'session')
  return walkActiveParentChain(nonSession, {
    getId: (entry) => entry.id,
    getParentId: (entry) => entry.parentId,
    isLeafCandidate: () => true,
    // Retain id-less `subagents:record` custom entries in line order so background status updates settle cleanly.
    keepEntry: (entry) => !entry.id && isPiSubagentRecordEntry(entry),
  })
}

function dropCompactedPrefix(
  branch: readonly ParsedPiEntry[],
): ParsedPiEntry[] {
  let latestCompactionIndex = -1
  for (let i = branch.length - 1; i >= 0; i--) {
    if (branch[i]!.type === 'compaction') {
      latestCompactionIndex = i
      break
    }
  }
  if (latestCompactionIndex < 0) return [...branch]
  const compaction = branch[latestCompactionIndex]!
  const firstKept =
    typeof compaction.raw.firstKeptEntryId === 'string' &&
    compaction.raw.firstKeptEntryId
      ? compaction.raw.firstKeptEntryId
      : null
  if (!firstKept) return [...branch]
  const keptIndex = branch.findIndex((entry) => entry.id === firstKept)
  if (keptIndex <= 0 || keptIndex > latestCompactionIndex) return [...branch]
  // Keep model/thinking metadata before compaction so the active model still resolves.
  const metadata = branch
    .slice(0, keptIndex)
    .filter(
      (entry) =>
        entry.type === 'model_change' || entry.type === 'thinking_level_change',
    )
  return [...metadata, ...branch.slice(keptIndex)]
}

/** Parse `pi` session JSONL lines by walking the active `parentId` branch from the latest entry. */
export function parsePiTranscript(
  lines: readonly IndexedLine[],
  sessionId: string,
): EngineParseResult {
  const parsed: ParsedPiEntry[] = []
  for (const line of lines) {
    const raw = parseIndexedLineRecord(line)
    if (!raw || typeof raw.type !== 'string') continue
    parsed.push({
      lineNumber: line.lineNumber,
      id: typeof raw.id === 'string' && raw.id ? raw.id : null,
      parentId:
        typeof raw.parentId === 'string' && raw.parentId ? raw.parentId : null,
      type: raw.type,
      raw,
    })
  }

  const branch = dropCompactedPrefix(walkActiveBranch(parsed))
  const messages: Message[] = []
  const pendingTools = new PendingToolTracker()
  const runningBgByAgentId = new Map<string, MessageToolCall>()
  const piRecordStatusById = new Map<string, string>()
  let model: string | undefined
  let effort: string | undefined
  let contextUsage: HerdrContextUsage | undefined

  const applyPiRecordStatus = (call: MessageToolCall, status: string): void => {
    if (status === 'queued' || status === 'running') {
      call.background = true
      call.status = 'running'
      call.isError = false
      return
    }
    const failed = status === 'failed' || status === 'error'
    call.isError = failed
    call.status = failed ? 'error' : 'done'
  }

  for (const entry of branch) {
    const createdAt = readTimestamp(entry.raw.timestamp)

    if (isPiSubagentRecordEntry(entry)) {
      const data = asRecord(entry.raw.data)
      const id = typeof data?.id === 'string' ? data.id.trim() : ''
      const status =
        typeof data?.status === 'string' ? data.status.trim().toLowerCase() : ''
      if (id && status) {
        piRecordStatusById.set(id, status)
        const tracked = runningBgByAgentId.get(id)
        if (tracked) {
          applyPiRecordStatus(tracked, status)
          if (status !== 'queued' && status !== 'running') {
            runningBgByAgentId.delete(id)
          }
        }
      }
      continue
    }

    if (entry.type === 'model_change') {
      const modelId =
        typeof entry.raw.modelId === 'string' ? entry.raw.modelId.trim() : ''
      const provider =
        typeof entry.raw.provider === 'string' ? entry.raw.provider.trim() : ''
      if (modelId) {
        model =
          provider && !modelId.startsWith(`${provider}/`)
            ? `${provider}/${modelId}`
            : modelId
      }
      continue
    }

    if (entry.type === 'thinking_level_change') {
      const level =
        typeof entry.raw.thinkingLevel === 'string'
          ? entry.raw.thinkingLevel.trim().toLowerCase()
          : typeof entry.raw.level === 'string'
            ? entry.raw.level.trim().toLowerCase()
            : ''
      if (level) effort = level
      continue
    }

    if (entry.type === 'compaction') {
      const summary =
        typeof entry.raw.summary === 'string' ? entry.raw.summary.trim() : ''
      if (summary) {
        messages.push({
          id: `pi:${sessionId}:L${entry.lineNumber}`,
          sessionId,
          role: 'system',
          text: sanitizeText(`[Compacted earlier context]\n\n${summary}`),
          createdAt,
        })
      }
      continue
    }

    if (entry.type !== 'message') continue
    const msg = asRecord(entry.raw.message)
    if (!msg) continue
    const role = typeof msg.role === 'string' ? msg.role : ''
    const msgTs = readTimestamp(msg.timestamp) || createdAt

    if (role === 'user') {
      const text = formatHcText(sanitizeText(extractTextContent(msg.content)))
      if (!text.trim()) continue
      messages.push({
        id: `pi:${sessionId}:${entry.id ?? `L${entry.lineNumber}`}`,
        sessionId,
        role: 'user',
        text,
        createdAt: msgTs,
      })
      continue
    }

    if (role === 'toolResult') {
      const callId =
        typeof msg.toolCallId === 'string'
          ? msg.toolCallId
          : typeof msg.tool_use_id === 'string'
            ? msg.tool_use_id
            : ''
      const target = pendingTools.settle(callId, {
        output: extractTextContent(msg.content),
        isError: msg.isError === true,
      })
      if (!target) continue
      const details = asRecord(msg.details)
      const isBg = !target.isError && details?.status === 'background'
      if (isBg) {
        target.background = true
        const agentId =
          (typeof details?.agentId === 'string' && details.agentId.trim()) ||
          callId
        const knownStatus = piRecordStatusById.get(agentId)
        if (knownStatus) {
          applyPiRecordStatus(target, knownStatus)
          if (knownStatus === 'queued' || knownStatus === 'running') {
            runningBgByAgentId.set(agentId, target)
          }
        } else {
          target.status = 'running'
          runningBgByAgentId.set(agentId, target)
        }
      }
      continue
    }

    if (role !== 'assistant') continue
    const rawModel = typeof msg.model === 'string' ? msg.model.trim() : ''
    const rawProvider =
      typeof msg.provider === 'string' ? msg.provider.trim() : ''
    if (rawModel) {
      model =
        rawProvider && !rawModel.startsWith(`${rawProvider}/`)
          ? `${rawProvider}/${rawModel}`
          : rawModel
    }
    const usage = asRecord(msg.usage)
    if (usage) {
      const nextUsage = computeAdditiveContextUsage({
        input: readNonNegativeNumber(usage.input) ?? 0,
        cacheRead: readNonNegativeNumber(usage.cacheRead) ?? 0,
        cacheWrite: readNonNegativeNumber(usage.cacheWrite) ?? 0,
        fallbackTotal: readPositiveNumber(usage.totalTokens) ?? 0,
        explicitMax:
          readPositiveNumber(usage.contextWindow) ??
          readPositiveNumber(usage.maxTokens),
        model,
      })
      if (nextUsage) contextUsage = nextUsage
    }

    const content = msg.content
    const draft = createAssistantDraft(
      `pi:${sessionId}:${entry.id ?? `L${entry.lineNumber}`}`,
      sessionId,
      msgTs,
    )

    if (typeof content === 'string') {
      appendAssistantText(draft, sanitizeText(content))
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
          appendAssistantThinking(draft, sanitizeText(rawThinking))
        } else if (block.type === 'text' && typeof block.text === 'string') {
          appendAssistantText(draft, sanitizeText(block.text))
        } else if (
          (block.type === 'toolCall' || block.type === 'tool_use') &&
          typeof block.name === 'string' &&
          block.name
        ) {
          const id =
            typeof block.id === 'string' && block.id
              ? block.id
              : `pi:${sessionId}:L${entry.lineNumber}:t${idx}`
          const call: MessageToolCall = {
            id,
            name: block.name,
            input: sanitizeInput(block.arguments ?? block.input),
            status: 'pending',
          }
          appendAssistantToolCall(draft, call)
          pendingTools.register(call)
        }
      }
    }

    syncAssistantDraft(draft)
    if (hasAssistantBody(draft)) {
      messages.push(draft.message)
    }
  }

  return {
    messages,
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(contextUsage ? { contextUsage } : {}),
  }
}
