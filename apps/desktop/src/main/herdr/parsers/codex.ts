import type {
  Message,
  MessageToolCall,
  ReplyBlock,
} from '../../../shared/bridge.ts'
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

const CONTEXT_ONLY_RE =
  /^(?:# AGENTS\.md instructions(?: for [^\r\n]+)?\r?\n\s*<INSTRUCTIONS>[\s\S]*<\/INSTRUCTIONS>(?:\s*<environment_context>[\s\S]*<\/environment_context>)?|<(environment_context|permissions instructions|turn_aborted|subagent_notification)>[\s\S]*<\/\1>)$/
const MEMORY_CITATION_RE = /<oai-mem-citation>[\s\S]*?<\/oai-mem-citation>/g
const IMAGE_OPEN_RE = /^<image name=\[Image #\d+\](?: path="[^"\r\n]+")?>$/

type AssistantDraft = {
  message: Message
  blocks: ReplyBlock[]
  tools: MessageToolCall[]
  texts: string[]
  thinkings: string[]
}

type TextReplyBlock = Extract<ReplyBlock, { text: string }>

type SeenText = {
  role: 'user' | 'assistant'
  text: string
  imageOnly?: boolean
  source: 'event' | 'response'
  ts: string
  paired: boolean
  block?: TextReplyBlock
}

type UserTurnBoundary = {
  messageIndex: number
  tokensBefore: number | null
}

function isContextOnly(text: string): boolean {
  return CONTEXT_ONLY_RE.test(text.trim())
}

function extractCodexText(value: unknown, isUser = false): string {
  if (typeof value === 'string')
    return isUser && isContextOnly(value) ? '' : value
  if (!Array.isArray(value)) return ''
  const parts: string[] = []
  for (let i = 0; i < value.length; i++) {
    const part = asRecord(value[i])
    if (!part || typeof part.text !== 'string') continue
    const type = typeof part.type === 'string' ? part.type : ''
    if (isUser && type === 'input_text') {
      const prevType = asRecord(value[i - 1])?.type
      const nextType = asRecord(value[i + 1])?.type
      const isEnvelope =
        (IMAGE_OPEN_RE.test(part.text) &&
          (nextType === 'input_image' || nextType === 'local_image')) ||
        (part.text === '</image>' &&
          (prevType === 'input_image' || prevType === 'local_image'))
      if (isEnvelope || isContextOnly(part.text)) continue
    }
    if (
      type === 'input_text' ||
      type === 'output_text' ||
      type === 'text' ||
      type === 'summary_text'
    ) {
      parts.push(part.text)
    }
  }
  return parts.join('\n')
}

function hasCodexContentImage(value: unknown): boolean {
  if (!Array.isArray(value)) return false
  return value.some((item) => {
    const type = asRecord(item)?.type
    return type === 'input_image' || type === 'local_image'
  })
}

function hasCodexEventImage(payload: Record<string, unknown>): boolean {
  return (
    (Array.isArray(payload.images) && payload.images.length > 0) ||
    (Array.isArray(payload.local_images) && payload.local_images.length > 0)
  )
}

function stripMemoryCitations(text: string): string {
  if (!text.includes('<oai-mem-citation>')) return text.trimEnd()
  return text.replace(MEMORY_CITATION_RE, '').trimEnd()
}

export function codexCallFailed(output: string): boolean {
  const head = output.slice(0, 2000)
  if (/^Script completed\b/m.test(head)) return false
  if (
    /^Script failed\b/m.test(head) ||
    head.includes('apply_patch verification failed')
  ) {
    return true
  }
  const match =
    /^(?:Process exited with code|Exit code:) (\d+)$/m.exec(head) ??
    /"exit_code":\s*(\d+)/.exec(head)
  return match !== null && match[1] !== '0'
}

function timestampsClose(a: string, b: string): boolean {
  if (a === b) return true
  const msA = Date.parse(a)
  const msB = Date.parse(b)
  return (
    Number.isFinite(msA) && Number.isFinite(msB) && Math.abs(msA - msB) <= 1000
  )
}

function syncAssistant(draft: AssistantDraft): void {
  draft.message.text = draft.texts.filter((t) => t.trim()).join('\n\n')
  const thinking = draft.thinkings.filter((t) => t.trim()).join('\n\n')
  if (thinking) draft.message.thinking = thinking
  if (draft.tools.length > 0) draft.message.tools = draft.tools
  if (draft.blocks.length > 0) draft.message.blocks = draft.blocks
}

/** Parse Codex rollout JSONL lines, deduplicating paired `event_msg` and `response_item` rows. */
export function parseCodexTranscript(
  lines: readonly IndexedLine[],
  sessionId: string,
): EngineParseResult {
  const messages: Message[] = []
  const userTurns: UserTurnBoundary[] = []
  const pendingTools = new Map<string, MessageToolCall>()
  const recent: SeenText[] = []
  let currentAssistant: AssistantDraft | null = null
  let model: string | undefined
  let effort: string | undefined
  let permissionMode: string | undefined
  let contextWindow: number | null = null
  let latestUsedTokens: number | null = null

  const observeTokenInfo = (
    info: Record<string, unknown> | null,
    fallbackWindow?: unknown,
  ): void => {
    const win =
      readPositiveNumber(info?.model_context_window) ??
      readPositiveNumber(info?.context_window) ??
      readPositiveNumber(fallbackWindow)
    if (win !== null) contextWindow = win
    const last = asRecord(info?.last_token_usage)
    if (!last) return
    const total = readPositiveNumber(last.total_tokens)
    const input = readNonNegativeNumber(last.input_tokens)
    const output = readNonNegativeNumber(last.output_tokens)
    const used = total ?? (input !== null ? input + (output ?? 0) : null)
    if (used !== null && used > 0) latestUsedTokens = used
  }

  const ensureAssistant = (lineNumber: number, ts: string): AssistantDraft => {
    if (!currentAssistant) {
      currentAssistant = {
        message: {
          id: `codex:${sessionId}:L${lineNumber}`,
          sessionId,
          role: 'assistant',
          text: '',
          createdAt: ts,
        },
        blocks: [],
        tools: [],
        texts: [],
        thinkings: [],
      }
      messages.push(currentAssistant.message)
    } else if (ts) {
      currentAssistant.message.createdAt = ts
    }
    return currentAssistant
  }

  const pushThinking = (text: string, lineNumber: number, ts: string): void => {
    const cleaned = sanitizeText(text)
    if (!cleaned.trim()) return
    const draft = ensureAssistant(lineNumber, ts)
    if (draft.thinkings.at(-1) === cleaned) return
    draft.thinkings.push(cleaned)
    draft.blocks.push({ type: 'thinking', text: cleaned })
    syncAssistant(draft)
  }

  const pushText = (
    role: 'user' | 'assistant',
    rawText: string,
    source: 'event' | 'response',
    lineNumber: number,
    ts: string,
    phase?: 'commentary' | 'final_answer',
  ): void => {
    const body =
      role === 'user'
        ? formatHcText(sanitizeText(rawText))
        : stripMemoryCitations(sanitizeText(rawText))
    if (!body.trim()) return

    const duplicate = [...recent]
      .reverse()
      .find(
        (other) =>
          !other.paired &&
          other.role === role &&
          other.source !== source &&
          other.text === body &&
          timestampsClose(other.ts, ts),
      )
    if (duplicate) {
      duplicate.paired = true
      if (duplicate.block && phase === 'commentary') {
        duplicate.block.commentary = true
      }
      return
    }

    if (role === 'user') {
      currentAssistant = null
      userTurns.push({
        messageIndex: messages.length,
        tokensBefore: latestUsedTokens,
      })
      messages.push({
        id: `codex:${sessionId}:L${lineNumber}`,
        sessionId,
        role: 'user',
        text: body,
        createdAt: ts,
      })
      recent.push({ role, text: body, source, ts, paired: false })
    } else {
      const draft = ensureAssistant(lineNumber, ts)
      const block: TextReplyBlock = {
        type: 'text',
        text: body,
        ...(phase === 'commentary' ? { commentary: true } : {}),
      }
      draft.texts.push(body)
      draft.blocks.push(block)
      syncAssistant(draft)
      recent.push({ role, text: body, source, ts, paired: false, block })
    }
    if (recent.length > 8) recent.shift()
  }

  const recordImageOnlyUserTurn = (
    source: 'event' | 'response',
    ts: string,
  ): void => {
    const duplicate = [...recent]
      .reverse()
      .find(
        (other) =>
          !other.paired &&
          other.role === 'user' &&
          other.imageOnly === true &&
          other.source !== source &&
          timestampsClose(other.ts, ts),
      )
    if (duplicate) {
      duplicate.paired = true
      return
    }
    currentAssistant = null
    userTurns.push({
      messageIndex: messages.length,
      tokensBefore: latestUsedTokens,
    })
    recent.push({
      role: 'user',
      text: '',
      imageOnly: true,
      source,
      ts,
      paired: false,
    })
    if (recent.length > 8) recent.shift()
  }

  const rollbackTurns = (numTurns: number): void => {
    let cut = 0
    let restoredTokens: number | null = null
    if (numTurns <= userTurns.length) {
      const cutIdx = userTurns.length - numTurns
      const boundary = userTurns[cutIdx]!
      cut = boundary.messageIndex
      restoredTokens = boundary.tokensBefore
      userTurns.length = cutIdx
    } else {
      userTurns.length = 0
    }
    for (let idx = cut; idx < messages.length; idx++) {
      for (const tool of messages[idx]!.tools ?? []) {
        pendingTools.delete(tool.id)
      }
    }
    messages.length = cut
    currentAssistant = null
    recent.length = 0
    latestUsedTokens = cut === 0 ? null : restoredTokens
  }

  const observeCodexSettings = (
    settings: Record<string, unknown>,
    clearMissingEffort = false,
  ): void => {
    const hasModel =
      typeof settings.model === 'string' && settings.model.trim().length > 0
    if (hasModel) model = (settings.model as string).trim()
    const collab = asRecord(settings.collaboration_mode)
    const collabSettings = asRecord(collab?.settings)
    const rawEffort =
      (typeof settings.effort === 'string' && settings.effort.trim()) ||
      (typeof settings.reasoning_effort === 'string' &&
        settings.reasoning_effort.trim()) ||
      (typeof settings.model_reasoning_effort === 'string' &&
        settings.model_reasoning_effort.trim()) ||
      (typeof collabSettings?.reasoning_effort === 'string' &&
        collabSettings.reasoning_effort.trim()) ||
      ''
    if (rawEffort) {
      effort = rawEffort.toLowerCase()
    } else if (
      settings.reasoning_effort === null ||
      (clearMissingEffort && hasModel)
    ) {
      effort = undefined
    }
    const rawMode =
      typeof collab?.mode === 'string'
        ? collab.mode.trim().toLowerCase()
        : typeof settings.collaboration_mode === 'string'
          ? settings.collaboration_mode.trim().toLowerCase()
          : ''
    if (rawMode === 'plan') permissionMode = 'plan'
    else if (rawMode === 'default' || rawMode === 'code') {
      permissionMode = 'default'
    }
  }

  for (const line of lines) {
    const entry = parseIndexedLineRecord(line)
    if (!entry || typeof entry.type !== 'string') continue
    if (entry.type === 'internal_chat_message_metadata_passthrough') continue

    const payload = asRecord(entry.payload)
    const ts = readTimestamp(entry.timestamp)

    if (entry.type === 'session_meta' || entry.type === 'turn_context') {
      if (payload) {
        observeCodexSettings(payload)
        observeTokenInfo(
          asRecord(payload.info),
          payload.model_context_window ?? payload.context_window,
        )
      }
      continue
    }

    if (!payload) continue

    if (entry.type === 'event_msg') {
      const evType = typeof payload.type === 'string' ? payload.type : ''
      if (evType === 'thread_settings_applied') {
        const tsRecord = asRecord(payload.thread_settings)
        if (tsRecord) observeCodexSettings(tsRecord, true)
      } else if (
        evType === 'user_message' &&
        (!payload.kind || payload.kind === 'plain')
      ) {
        const userText = extractCodexText(payload.message, true)
        if (userText.trim()) {
          pushText('user', userText, 'event', line.lineNumber, ts)
        } else if (hasCodexEventImage(payload)) {
          recordImageOnlyUserTurn('event', ts)
        }
      } else if (evType === 'agent_message') {
        const phase =
          payload.phase === 'commentary' || payload.phase === 'final_answer'
            ? payload.phase
            : undefined
        pushText(
          'assistant',
          extractCodexText(payload.message),
          'event',
          line.lineNumber,
          ts,
          phase,
        )
      } else if (evType === 'agent_reasoning') {
        pushThinking(
          extractCodexText(payload.text ?? payload.message),
          line.lineNumber,
          ts,
        )
      } else if (evType === 'token_count') {
        observeTokenInfo(
          asRecord(payload.info),
          payload.model_context_window ?? payload.context_window,
        )
      } else if (evType === 'task_started') {
        currentAssistant = null
      } else if (evType === 'task_complete') {
        const errMsg = asRecord(payload.error)?.message
        if (typeof errMsg === 'string' && errMsg.trim()) {
          pushText(
            'assistant',
            `Error: ${errMsg.trim()}`,
            'event',
            line.lineNumber,
            ts,
          )
        }
        currentAssistant = null
      } else if (evType === 'thread_rolled_back') {
        const numTurns = readPositiveNumber(payload.num_turns)
        if (numTurns !== null && Number.isSafeInteger(numTurns)) {
          rollbackTurns(numTurns)
        }
      }
      continue
    }

    if (entry.type !== 'response_item') continue
    const itemType = typeof payload.type === 'string' ? payload.type : ''
    if (itemType === 'internal_chat_message_metadata_passthrough') continue

    if (itemType === 'message') {
      const role = typeof payload.role === 'string' ? payload.role : ''
      if (role === 'developer' || role === 'system') continue
      if (role === 'user') {
        const userText = extractCodexText(payload.content, true)
        if (userText.trim()) {
          pushText('user', userText, 'response', line.lineNumber, ts)
        } else if (hasCodexContentImage(payload.content)) {
          recordImageOnlyUserTurn('response', ts)
        }
      } else if (role === 'assistant') {
        const body = extractCodexText(payload.content)
        if (payload.channel === 'analysis') {
          pushThinking(body, line.lineNumber, ts)
        } else if (!payload.recipient || payload.recipient === 'all') {
          const phase =
            payload.phase === 'commentary' || payload.phase === 'final_answer'
              ? payload.phase
              : undefined
          pushText('assistant', body, 'response', line.lineNumber, ts, phase)
        }
      }
    } else if (itemType === 'reasoning') {
      pushThinking(
        extractCodexText(payload.summary ?? payload.content),
        line.lineNumber,
        ts,
      )
    } else if (
      itemType === 'function_call' ||
      itemType === 'custom_tool_call'
    ) {
      const name =
        typeof payload.name === 'string' && payload.name ? payload.name : 'tool'
      const rawArgs =
        itemType === 'function_call' ? payload.arguments : payload.input
      let parsedInput: unknown = rawArgs
      if (typeof rawArgs === 'string') {
        try {
          parsedInput = JSON.parse(rawArgs)
        } catch {
          parsedInput = rawArgs
        }
      }
      const callId =
        typeof payload.call_id === 'string' && payload.call_id
          ? payload.call_id
          : `codex:${sessionId}:L${line.lineNumber}`
      const call: MessageToolCall = {
        id: callId,
        name,
        input: sanitizeInput(parsedInput),
        status: 'pending',
      }
      const draft = ensureAssistant(line.lineNumber, ts)
      draft.tools.push(call)
      draft.blocks.push({ type: 'tool', id: callId })
      syncAssistant(draft)
      pendingTools.set(callId, call)
    } else if (
      itemType === 'function_call_output' ||
      itemType === 'custom_tool_call_output'
    ) {
      const callId = typeof payload.call_id === 'string' ? payload.call_id : ''
      const target = callId ? pendingTools.get(callId) : undefined
      if (!target) continue
      const output = sanitizeToolOutput(extractCodexText(payload.output))
      target.output = output
      target.isError = codexCallFailed(output)
      target.status = target.isError ? 'error' : 'done'
      pendingTools.delete(callId)
    }
  }

  const maxTokens = contextWindow ?? inferKnownContextWindow(model)
  const contextUsage =
    latestUsedTokens !== null
      ? buildContextUsage(latestUsedTokens, maxTokens)
      : undefined

  return {
    messages,
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(permissionMode ? { permissionMode } : {}),
    ...(contextUsage ? { contextUsage } : {}),
  }
}
