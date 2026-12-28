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
  const byId = new Map<string, ParsedPiEntry>()
  let leaf: ParsedPiEntry | undefined

  for (const entry of entries) {
    if (entry.type === 'session') continue
    if (entry.id) {
      byId.set(entry.id, entry)
      leaf = entry
    }
  }

  if (!leaf) return entries.filter((entry) => entry.type !== 'session')

  const chain: ParsedPiEntry[] = []
  const seen = new Set<string>()
  let cursor: ParsedPiEntry | undefined = leaf
  while (cursor?.id && !seen.has(cursor.id)) {
    seen.add(cursor.id)
    chain.push(cursor)
    cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined
  }
  const activeSet = new Set(chain)
  // Retain id-less `subagents:record` custom entries in line order so background status updates settle cleanly.
  return entries.filter(
    (entry) =>
      activeSet.has(entry) || (!entry.id && isPiSubagentRecordEntry(entry)),
  )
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
  const pendingTools = new Map<string, MessageToolCall>()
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
      const target = callId ? pendingTools.get(callId) : undefined
      if (!target) continue
      target.output = sanitizeToolOutput(extractTextContent(msg.content))
      target.isError = msg.isError === true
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
      } else {
        target.status = target.isError ? 'error' : 'done'
      }
      pendingTools.delete(callId)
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
      const input = readNonNegativeNumber(usage.input) ?? 0
      const cacheRead = readNonNegativeNumber(usage.cacheRead) ?? 0
      const cacheWrite = readNonNegativeNumber(usage.cacheWrite) ?? 0
      const inputSum = input + cacheRead + cacheWrite
      const used =
        inputSum > 0 ? inputSum : (readPositiveNumber(usage.totalTokens) ?? 0)
      if (used > 0) {
        const maxTokens =
          readPositiveNumber(usage.contextWindow) ??
          readPositiveNumber(usage.maxTokens) ??
          inferKnownContextWindow(model)
        contextUsage = buildContextUsage(used, maxTokens)
      }
    }

    const content = msg.content
    const blocks: ReplyBlock[] = []
    const tools: MessageToolCall[] = []
    const texts: string[] = []
    const thinkings: string[] = []

    if (typeof content === 'string') {
      const text = sanitizeText(content)
      if (text.trim()) {
        texts.push(text)
        blocks.push({ type: 'text', text })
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
            thinkings.push(text)
            blocks.push({ type: 'thinking', text })
          }
        } else if (block.type === 'text' && typeof block.text === 'string') {
          const text = sanitizeText(block.text)
          if (text.trim()) {
            texts.push(text)
            blocks.push({ type: 'text', text })
          }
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
          tools.push(call)
          blocks.push({ type: 'tool', id })
          pendingTools.set(id, call)
        }
      }
    }

    const text = texts.filter((t) => t.trim()).join('\n\n')
    const thinking = thinkings.filter((t) => t.trim()).join('\n\n')
    if (text.trim() || thinking.trim() || tools.length > 0) {
      messages.push({
        id: `pi:${sessionId}:${entry.id ?? `L${entry.lineNumber}`}`,
        sessionId,
        role: 'assistant',
        text,
        ...(thinking ? { thinking } : {}),
        ...(tools.length > 0 ? { tools } : {}),
        ...(blocks.length > 0 ? { blocks } : {}),
        createdAt: msgTs,
      })
    }
  }

  return {
    messages,
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(contextUsage ? { contextUsage } : {}),
  }
}
