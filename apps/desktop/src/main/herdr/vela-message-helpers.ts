/**
 * Electron-free message projection, chronological sorting, and tool-result folding
 * helpers shared by `herdr/vela-remote.ts`, `herdr/vela-direct-read.ts`, and
 * `herdr/vela-rpc-merge.ts` without importing any legacy `main/runtime-*.ts` module.
 */

import type {
  Message,
  MessageToolCall,
  ReplyBlock,
} from '../../shared/bridge.ts'
import { stripUiTurnContract } from '../../shared/intelligent-ui/ui-turn-contract.ts'
import { extractToolMcpApp } from '../artifacts/mcp-tool-meta.ts'
import {
  assistantBlocks,
  isOutputImagePart,
  outputBlocks,
  sourcePart,
} from '../output-image-parts.ts'
import { userMedia } from '../user-image-slots.ts'
import { clipToolInput } from './vela-tool-input-clip.ts'

export { clipToolInput }

export type BridgedMessage = {
  id: string
  sessionId: string
  runId: string | null
  kind: string
  role: 'user' | 'assistant' | 'tool' | 'system' | null
  text: string
  content: unknown
  senderName?: string
  senderId?: string
  display?: boolean
  clientMessageIds?: string[]
  /** Channel delivery receipt; `messageId` names the persisted assistant message it belongs to. */
  delivery?: { messageId?: string }
  details?: unknown
  createdAt: string
}

type ToolResultSource = { id: string; details?: unknown }

const BACKGROUND_NOTE_PREFIX_RE = /(?:^|\n\n)\[Background note\] /
const TOOL_OUTPUT_PREVIEW_MAX = 12_000

/** Extracts plain text from either a string or an array of `{ type: 'text', text }` parts. */
export function extractContentText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter(
      (part): part is { type: string; text: string } =>
        typeof part === 'object' &&
        part !== null &&
        (part as { type?: unknown }).type === 'text' &&
        typeof (part as { text?: unknown }).text === 'string',
    )
    .map((part) => part.text)
    .join('\n')
}

/** Deterministic chronological comparator for messages & notices (`createdAt`, then `id`). */
export function compareMessagesChronological(
  a: { createdAt: string; id: string },
  b: { createdAt: string; id: string },
): number {
  return a.createdAt === b.createdAt
    ? a.id.localeCompare(b.id)
    : a.createdAt.localeCompare(b.createdAt)
}

/** Returns whether a user message carries a leading or paragraph-level `[Background note] ` block. */
export function hasBackgroundNotePrefix(text: string): boolean {
  return BACKGROUND_NOTE_PREFIX_RE.test(text)
}

function needsVisibleUserText(text: string): boolean {
  return text.startsWith('[Managed worktree] ') || hasBackgroundNotePrefix(text)
}

export function visibleUserMessageText(
  text: string,
  details?: unknown,
): string {
  let visible = text
  if (
    needsVisibleUserText(text) &&
    typeof details === 'object' &&
    details !== null
  ) {
    const dreamHumanText = (details as { dreamHumanText?: unknown })
      .dreamHumanText
    if (typeof dreamHumanText === 'string' && dreamHumanText.trim()) {
      visible = dreamHumanText
    }
  }
  return stripUiTurnContract(visible)
}

function clipToolOutput(text: string): string {
  if (text.length <= TOOL_OUTPUT_PREVIEW_MAX) return text
  return `${text.slice(0, TOOL_OUTPUT_PREVIEW_MAX)}\n…(truncated)`
}

function formatContentParts(content: readonly unknown[]): string | undefined {
  const parts = content
    .map((item) => {
      if (typeof item !== 'object' || item === null) return ''
      const part = item as Record<string, unknown>
      if (
        (part.type === 'text' || part.type === 'inputText') &&
        typeof part.text === 'string'
      ) {
        return part.text
      }
      if (isOutputImagePart(part)) return '[image]'
      return ''
    })
    .filter(Boolean)
  return parts.length > 0 ? parts.join('\n') : undefined
}

/** Converts a Vela tool result payload into a bounded readable preview string. */
export function formatToolOutputPreview(raw: unknown): string | undefined {
  if (raw == null) return undefined
  if (isOutputImagePart(raw)) return '[image]'
  if (typeof raw === 'string') {
    return raw ? clipToolOutput(raw) : undefined
  }
  if (typeof raw !== 'object') return String(raw)
  if (Array.isArray(raw)) {
    const formatted = formatContentParts(raw)
    if (formatted) return clipToolOutput(formatted)
  }
  const obj = raw as Record<string, unknown>
  if (
    (obj.type === 'text' || obj.type === 'error-text') &&
    typeof obj.value === 'string'
  ) {
    return obj.value ? clipToolOutput(obj.value) : undefined
  }
  if (obj.type === 'execution-denied') {
    return typeof obj.reason === 'string' && obj.reason
      ? obj.reason
      : 'Execution denied'
  }
  if ((obj.type === 'json' || obj.type === 'error-json') && 'value' in obj) {
    try {
      return clipToolOutput(
        JSON.stringify(
          obj.value,
          (_key, value) => (isOutputImagePart(value) ? '[image]' : value),
          2,
        ),
      )
    } catch {
      return String(obj.value)
    }
  }
  if (obj.type === 'content' && Array.isArray(obj.value)) {
    const formatted = formatContentParts(obj.value)
    return formatted ? clipToolOutput(formatted) : undefined
  }
  if (Array.isArray(obj.content)) {
    const formatted = formatContentParts(obj.content)
    return formatted ? clipToolOutput(formatted) : undefined
  }
  try {
    return clipToolOutput(
      JSON.stringify(
        raw,
        (_key, value) => (isOutputImagePart(value) ? '[image]' : value),
        2,
      ),
    )
  } catch {
    return undefined
  }
}

function extractThinkingText(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined
  const parts = content
    .filter(
      (part): part is { type: string; text: string } =>
        typeof part === 'object' &&
        part !== null &&
        (part as { type?: unknown }).type === 'thinking' &&
        typeof (part as { text?: unknown }).text === 'string',
    )
    .map((part) => part.text.trim())
    .filter(Boolean)
  return parts.length > 0 ? parts.join('\n\n') : undefined
}

function isToolResultError(rec: Record<string, unknown>): boolean {
  if (rec.isError === true) return true
  const out = rec.output
  if (typeof out !== 'object' || out === null) return false
  const outRec = out as Record<string, unknown>
  return (
    outRec.type === 'error-text' ||
    outRec.type === 'error-json' ||
    outRec.type === 'execution-denied' ||
    (outRec.type === 'content' && outRec.isError === true)
  )
}

export function extractToolResults(
  content: unknown,
  source?: ToolResultSource,
) {
  if (!Array.isArray(content)) return []
  const detailsByCall =
    source?.details &&
    typeof source.details === 'object' &&
    !Array.isArray(source.details)
      ? (source.details as Record<string, unknown>)
      : undefined
  return content.flatMap(
    (
      part,
      index,
    ): (Pick<MessageToolCall, 'output' | 'resultBlocks' | 'mcpApp'> & {
      toolCallId: string
      isError: boolean
      callDetails?: unknown
    })[] => {
      if (part?.type !== 'tool_result' || typeof part.toolCallId !== 'string')
        return []
      const { toolCallId } = part
      const output = formatToolOutputPreview(part.output)
      const refs = source && sourcePart(source.details, source.id, index)
      const resultBlocks =
        refs &&
        outputBlocks(part.output, undefined, (item) => ({
          kind: 'message',
          ...refs,
          callId: toolCallId,
          item,
        }))
      const isError = isToolResultError(part)
      const callDetails = detailsByCall?.[toolCallId]
      const mcpApp =
        !isError && typeof part.toolName === 'string'
          ? extractToolMcpApp(part.toolName, callDetails)
          : undefined
      return [
        {
          toolCallId,
          isError,
          ...(output !== undefined && { output }),
          ...(resultBlocks && { resultBlocks }),
          ...(mcpApp && { mcpApp }),
          ...(callDetails !== undefined && { callDetails }),
        },
      ]
    },
  )
}

/** Applies persisted `tool_result` outputs and errors onto matching `tool_call` entries. */
export function foldToolResults(
  content: unknown,
  byId: ReadonlyMap<string, MessageToolCall>,
  source?: ToolResultSource,
): void {
  for (const res of extractToolResults(content, source)) {
    const target = byId.get(res.toolCallId)
    if (!target) continue
    target.status = res.isError ? 'error' : 'done'
    if (res.output !== undefined) target.output = res.output
    if (res.resultBlocks) target.resultBlocks = res.resultBlocks
    const mcpApp =
      res.mcpApp ??
      (!res.isError
        ? extractToolMcpApp(target.name, res.callDetails)
        : undefined)
    if (mcpApp) target.mcpApp = mcpApp
    if (res.isError) target.isError = true
  }
}

export function extractToolCalls(
  content: unknown,
  source?: ToolResultSource,
): MessageToolCall[] {
  if (!Array.isArray(content)) return []
  const calls: MessageToolCall[] = []
  const byId = new Map<string, MessageToolCall>()
  for (const part of content) {
    if (typeof part !== 'object' || part === null) continue
    const rec = part as Record<string, unknown>
    if (
      rec.type === 'tool_call' &&
      typeof rec.toolCallId === 'string' &&
      typeof rec.toolName === 'string'
    ) {
      const entry: MessageToolCall = {
        id: rec.toolCallId,
        name: rec.toolName,
        ...(rec.input !== undefined ? { input: clipToolInput(rec.input) } : {}),
        status: 'pending',
      }
      calls.push(entry)
      byId.set(entry.id, entry)
    }
  }
  foldToolResults(content, byId, source)
  return calls
}

function nativePartOf(
  details: unknown,
  runId: string | null,
): Message['nativePart'] {
  if (
    !runId ||
    !details ||
    typeof details !== 'object' ||
    !('nativePart' in details)
  )
    return
  const part = details.nativePart
  if (
    part &&
    typeof part === 'object' &&
    'final' in part &&
    typeof part.final === 'boolean'
  )
    return {
      runId,
      final: part.final,
      ...('messageIds' in part &&
      Array.isArray(part.messageIds) &&
      part.messageIds.every((id) => typeof id === 'string')
        ? { messageIds: part.messageIds }
        : {}),
    }
}

function nativeTools(msg: BridgedMessage, tools: MessageToolCall[]) {
  const { details } = msg
  if (
    !details ||
    typeof details !== 'object' ||
    !('tools' in details) ||
    !Array.isArray(details.tools)
  )
    return
  const seen = new Set(tools.map((tool) => tool.id))
  const owners =
    'toolOwners' in details && Array.isArray(details.toolOwners)
      ? details.toolOwners
      : []
  for (const [index, item] of details.tools.entries()) {
    if (
      !item ||
      typeof item.id !== 'string' ||
      typeof item.name !== 'string' ||
      seen.has(item.id)
    )
      continue
    seen.add(item.id)
    const result = item.output ?? item.content
    const owner = owners[index]
    const messageId = typeof owner === 'string' ? owner : msg.id
    const resultBlocks =
      item.status === 'in_progress'
        ? undefined
        : outputBlocks(
            result,
            item.status === 'failed' ? undefined : item.name,
            (part) => ({
              kind: 'native',
              messageId,
              callId: item.id,
              item: part,
            }),
          )
    const output = resultBlocks ? undefined : formatToolOutputPreview(result)
    tools.push({
      id: item.id,
      name: item.name,
      input: clipToolInput(item.input),
      status:
        item.status === 'failed'
          ? 'error'
          : item.status === 'completed'
            ? 'done'
            : 'pending',
      ...(item.status === 'failed' ? { isError: true } : {}),
      ...(output ? { output } : {}),
      ...(resultBlocks && { resultBlocks }),
    })
  }
}

function nativeBlocks(details: unknown): ReplyBlock[] | undefined {
  if (!details || typeof details !== 'object') return
  const raw = (details as { blocks?: unknown }).blocks
  if (!Array.isArray(raw)) return
  const blocks: ReplyBlock[] = []
  for (const part of raw) {
    if (!part || typeof part !== 'object') continue
    const rec = part as Record<string, unknown>
    const index = typeof rec.index === 'number' ? rec.index : undefined
    if (
      (rec.type === 'text' || rec.type === 'thinking') &&
      typeof rec.text === 'string'
    ) {
      blocks.push({
        type: rec.type,
        text: rec.text,
        ...(index !== undefined ? { index } : {}),
        ...(rec.commentary === true ? { commentary: true } : {}),
      })
    } else if (rec.type === 'tool' && typeof rec.id === 'string') {
      blocks.push({
        type: 'tool',
        id: rec.id,
        ...(index !== undefined ? { index } : {}),
      })
    }
  }
  return blocks.length > 0 ? blocks : undefined
}

function nativeDurationMs(details: unknown): number | undefined {
  if (!details || typeof details !== 'object') return
  const value = (details as { durationMs?: unknown }).durationMs
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : undefined
}

export function toDesktopMessage(
  msg: BridgedMessage,
  clientMessageId?: string,
): Message | undefined {
  if (msg.role === 'tool' || !msg.role) return undefined
  if (msg.role === 'system' && msg.display !== true) return undefined
  if (msg.kind === 'custom_message' && msg.display !== true) return undefined
  const { slots, files } = userMedia(msg)
  const text =
    msg.role === 'user'
      ? visibleUserMessageText(msg.text, msg.details) ||
        (files.length ? `[Attached: ${files.join(', ')}]` : '')
      : msg.text
  const thinking =
    msg.role === 'assistant' ? extractThinkingText(msg.content) : undefined
  const tools =
    msg.role === 'assistant'
      ? extractToolCalls(msg.content, {
          ...msg,
          id: msg.delivery?.messageId ?? msg.id,
        })
      : []
  const nativePart =
    msg.role === 'assistant' ? nativePartOf(msg.details, msg.runId) : undefined
  if (nativePart) nativeTools(msg, tools)
  const blocks =
    msg.role === 'assistant'
      ? nativePart
        ? nativeBlocks(msg.details)
        : assistantBlocks(msg)
      : undefined
  const durationMs =
    msg.role === 'assistant' ? nativeDurationMs(msg.details) : undefined
  if (
    !nativePart &&
    !text &&
    !thinking &&
    !blocks?.length &&
    tools.length === 0 &&
    msg.role === 'assistant'
  ) {
    return undefined
  }
  const persistedIds = msg.clientMessageIds?.filter(
    (id): id is string => typeof id === 'string' && id.length > 0,
  )
  const [primaryClientId] = persistedIds?.length
    ? persistedIds
    : clientMessageId
      ? [clientMessageId]
      : []
  return {
    id: msg.id,
    sessionId: msg.sessionId,
    role: msg.role,
    text,
    createdAt: msg.createdAt,
    ...(slots.length ? { images: slots.map((slot) => slot.image) } : {}),
    ...(msg.senderName ? { senderName: msg.senderName } : {}),
    ...(primaryClientId ? { clientMessageId: primaryClientId } : {}),
    ...(persistedIds?.length ? { clientMessageIds: persistedIds } : {}),
    ...(nativePart ? { nativePart } : {}),
    ...(msg.role === 'assistant' && msg.runId ? { runId: msg.runId } : {}),
    ...(blocks ? { blocks } : {}),
    ...(thinking ? { thinking } : {}),
    ...(tools.length > 0 ? { tools } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(msg.delivery?.messageId
      ? {
          sourceMessageId: msg.delivery.messageId,
          ...(msg.runId ? { sourceRunId: msg.runId } : {}),
        }
      : {}),
  }
}
