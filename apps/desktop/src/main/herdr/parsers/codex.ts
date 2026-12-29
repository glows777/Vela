import type { Message, MessageToolCall } from '../../../shared/bridge.ts'
import {
  buildCompactedMessage,
  formatCompactedMessageText,
} from '../../../shared/herdr-compaction.ts'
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
} from './normalize.ts'
import {
  type AssistantDraft,
  appendAssistantText,
  appendAssistantThinking,
  appendAssistantToolCall,
  createAssistantDraft,
  PendingToolTracker,
  resolveSubsetUsedTokens,
  rollbackTurnHistory,
  syncAssistantDraft,
  type TextReplyBlock,
  type UserTurnBoundary,
} from './turn-reducer.ts'
import type { EngineParseResult, IndexedLine } from './types.ts'

const CONTEXT_ONLY_RE =
  /^(?:# AGENTS\.md instructions(?: for [^\r\n]+)?\r?\n\s*<INSTRUCTIONS>[\s\S]*<\/INSTRUCTIONS>(?:\s*<environment_context>[\s\S]*<\/environment_context>)?|<(environment_context|permissions instructions|turn_aborted|subagent_notification)>[\s\S]*<\/\1>)$/
const MEMORY_CITATION_RE = /<oai-mem-citation>[\s\S]*?<\/oai-mem-citation>/g
const IMAGE_OPEN_RE = /^<image name=\[Image #\d+\](?: path="[^"\r\n]+")?>$/

type SeenText = {
  role: 'user' | 'assistant'
  text: string
  imageOnly?: boolean
  source: 'event' | 'response'
  ts: string
  paired: boolean
  block?: TextReplyBlock
}

function isContextOnly(text: string): boolean {
  const trimmed = text.trim()
  return (
    CONTEXT_ONLY_RE.test(trimmed) ||
    trimmed.startsWith('The following is the Codex agent history') ||
    trimmed.includes('>>> RETAINED USER INSTRUCTIONS START')
  )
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

/** Parse Codex rollout JSONL lines, deduplicating paired `event_msg` and `response_item` rows. */
export function parseCodexTranscript(
  lines: readonly IndexedLine[],
  sessionId: string,
): EngineParseResult {
  const messages: Message[] = []
  const userTurns: UserTurnBoundary[] = []
  const pendingTools = new PendingToolTracker()
  const recent: SeenText[] = []
  let currentAssistant: AssistantDraft | null = null
  const compactionTrack: { lastSaid: Message | null } = { lastSaid: null }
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
    const used = resolveSubsetUsedTokens({
      totalTokens: readPositiveNumber(last.total_tokens),
      inputTokens: readNonNegativeNumber(last.input_tokens),
      outputTokens: readNonNegativeNumber(last.output_tokens),
    })
    if (used !== null) latestUsedTokens = used
  }

  const ensureAssistant = (lineNumber: number, ts: string): AssistantDraft => {
    if (!currentAssistant) {
      currentAssistant = createAssistantDraft(
        `codex:${sessionId}:L${lineNumber}`,
        sessionId,
        ts,
      )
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
    if (appendAssistantThinking(draft, cleaned, { dedupeLast: true })) {
      syncAssistantDraft(draft)
    }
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
      compactionTrack.lastSaid = null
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
      const block = appendAssistantText(draft, body, {
        commentary: phase === 'commentary',
      })
      syncAssistantDraft(draft)
      compactionTrack.lastSaid = draft.message
      recent.push({
        role,
        text: body,
        source,
        ts,
        paired: false,
        ...(block ? { block } : {}),
      })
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
    compactionTrack.lastSaid = null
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
    latestUsedTokens = rollbackTurnHistory({
      messages,
      userTurns,
      numTurns,
      pendingTools,
    })
    currentAssistant = null
    compactionTrack.lastSaid = null
    recent.length = 0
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

    if (entry.type === 'compacted') {
      currentAssistant = null
      let summary = stripMemoryCitations(
        sanitizeText(extractCodexText(payload.message ?? '')),
      ).trim()
      if (!summary) {
        messages.push(
          buildCompactedMessage({
            id: `codex:${sessionId}:L${line.lineNumber}`,
            sessionId,
            createdAt: ts,
          }),
        )
        compactionTrack.lastSaid = null
        continue
      }
      const said = compactionTrack.lastSaid
      const saidText = said?.text.trim() ?? ''
      const saidHasNoTools = !said?.tools || said.tools.length === 0
      if (
        said &&
        saidHasNoTools &&
        saidText &&
        `\n${summary}`.endsWith(`\n${saidText}`)
      ) {
        // Local compaction writes the multi-page summary as a normal assistant reply
        // immediately before the `compacted` record; fold that reply in place keeping its ID.
        said.role = 'system'
        said.text = formatCompactedMessageText(saidText)
        delete said.thinking
        delete said.blocks
        for (let i = recent.length - 1; i >= 0; i--) {
          if (recent[i]!.role === 'assistant' && recent[i]!.text === saidText) {
            recent.splice(i, 1)
          }
        }
        compactionTrack.lastSaid = null
        continue
      }
      if (summary.startsWith('Another language model started')) {
        const nl = summary.indexOf('\n')
        if (nl >= 0) summary = summary.slice(nl + 1).trim()
      }
      messages.push(
        buildCompactedMessage({
          id: `codex:${sessionId}:L${line.lineNumber}`,
          sessionId,
          summary,
          createdAt: ts,
        }),
      )
      compactionTrack.lastSaid = null
      continue
    }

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
      appendAssistantToolCall(draft, call)
      syncAssistantDraft(draft)
      compactionTrack.lastSaid = null
      pendingTools.register(call)
    } else if (
      itemType === 'function_call_output' ||
      itemType === 'custom_tool_call_output'
    ) {
      const callId = typeof payload.call_id === 'string' ? payload.call_id : ''
      pendingTools.settle(callId, {
        output: extractCodexText(payload.output),
        isError: codexCallFailed,
      })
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
