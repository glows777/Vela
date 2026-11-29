import type { RuntimeEvent, StreamDeltaEvent } from '@glows777/vela'
import type { Event, MessageToolCall, StreamEvent } from '../shared/bridge.ts'

const TOOL_OUTPUT_PREVIEW_MAX = 12_000

function clipToolOutput(text: string): string {
  if (text.length <= TOOL_OUTPUT_PREVIEW_MAX) return text
  return `${text.slice(0, TOOL_OUTPUT_PREVIEW_MAX)}\n…(truncated)`
}

function readTextArray(content: unknown): string {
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

function parseToolOutputDelta(
  raw: string,
): { text: string; replace: boolean } | undefined {
  if (!raw) return undefined
  const trimmed = raw.trim()
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown
      if (typeof parsed === 'object' && parsed !== null) {
        const obj = parsed as Record<string, unknown>
        if (Array.isArray(obj.content)) {
          const text = readTextArray(obj.content)
          return text
            ? { text: clipToolOutput(text), replace: true }
            : undefined
        }
        const formatted = formatToolOutputPreview(obj)
        return formatted ? { text: formatted, replace: true } : undefined
      }
    } catch {
      // Plain text starting with `{` — fall through to incremental delta.
    }
  }
  return { text: raw, replace: false }
}

/** Converts a Runtime tool result payload into a bounded readable preview string. */
function formatToolOutputPreview(raw: unknown): string | undefined {
  if (raw == null) return undefined
  if (typeof raw === 'string') {
    return raw ? clipToolOutput(raw) : undefined
  }
  if (typeof raw !== 'object') return String(raw)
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
      return clipToolOutput(JSON.stringify(obj.value, null, 2))
    } catch {
      return String(obj.value)
    }
  }
  if (obj.type === 'content' && Array.isArray(obj.value)) {
    const parts = obj.value
      .map((item) => {
        if (typeof item !== 'object' || item === null) return ''
        const part = item as Record<string, unknown>
        if (part.type === 'text' && typeof part.text === 'string') {
          return part.text
        }
        if (part.type === 'image') return '[image]'
        return ''
      })
      .filter(Boolean)
    return parts.length > 0 ? clipToolOutput(parts.join('\n')) : undefined
  }
  if (Array.isArray(obj.content)) {
    const text = readTextArray(obj.content)
    if (text) return clipToolOutput(text)
  }
  try {
    return clipToolOutput(JSON.stringify(raw, null, 2))
  } catch {
    return undefined
  }
}

export function extractThinkingText(content: unknown): string | undefined {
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

export function extractToolCalls(content: unknown): MessageToolCall[] {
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
        ...(rec.input !== undefined ? { input: rec.input } : {}),
        status: 'pending',
      }
      calls.push(entry)
      byId.set(entry.id, entry)
    } else if (
      rec.type === 'tool_result' &&
      typeof rec.toolCallId === 'string'
    ) {
      const target = byId.get(rec.toolCallId)
      if (!target) continue
      const isError = isToolResultError(rec)
      const output = formatToolOutputPreview(rec.output)
      if (output !== undefined) target.output = output
      target.status = isError ? 'error' : 'done'
      if (isError) {
        target.isError = true
      }
    }
  }
  return calls
}

function extractToolResults(
  content: unknown,
): Array<{ toolCallId: string; output?: string; isError: boolean }> {
  if (!Array.isArray(content)) return []
  const results: Array<{
    toolCallId: string
    output?: string
    isError: boolean
  }> = []
  for (const part of content) {
    if (typeof part !== 'object' || part === null) continue
    const rec = part as Record<string, unknown>
    if (rec.type !== 'tool_result' || typeof rec.toolCallId !== 'string') {
      continue
    }
    const isError = isToolResultError(rec)
    const output = formatToolOutputPreview(rec.output)
    results.push({
      toolCallId: rec.toolCallId,
      ...(output !== undefined ? { output } : {}),
      isError,
    })
  }
  return results
}

/** Applies persisted `tool_result` outputs and errors onto matching `tool_call` entries. */
export function foldToolResults(
  content: unknown,
  byId: ReadonlyMap<string, MessageToolCall>,
): void {
  for (const res of extractToolResults(content)) {
    const target = byId.get(res.toolCallId)
    if (!target) continue
    target.status = res.isError ? 'error' : 'done'
    if (res.output !== undefined) target.output = res.output
    if (res.isError) target.isError = true
  }
}

/** Maps a high-frequency in-memory Runtime delta frame onto the unified desktop `stream` event. */
export function mapStreamDeltaEvent(
  delta: StreamDeltaEvent,
  channel: 'local' | 'lark',
): Event | undefined {
  switch (delta.type) {
    case 'text_delta':
      return {
        type: 'stream',
        channel,
        value: {
          type: 'text_delta',
          sessionId: delta.sessionId,
          runId: delta.runId,
          delta: delta.delta,
        },
      }
    case 'thinking_delta':
      return {
        type: 'stream',
        channel,
        value: {
          type: 'thinking_delta',
          sessionId: delta.sessionId,
          runId: delta.runId,
          delta: delta.delta,
        },
      }
    case 'tool_output_delta': {
      const parsed = parseToolOutputDelta(delta.delta)
      if (!parsed) return undefined
      return {
        type: 'stream',
        channel,
        value: {
          type: 'tool_output_delta',
          sessionId: delta.sessionId,
          runId: delta.runId,
          toolCallId: delta.toolCallId,
          toolName: delta.toolName,
          delta: parsed.text,
          ...(parsed.replace ? { replace: true } : {}),
        },
      }
    }
    case 'bash_output_delta':
      // Interactive CLI `execBash` (`bashId`) output is separate from agent tool cards.
      return undefined
    default:
      return undefined
  }
}

export function mapStreamRuntimeEvent(
  event: RuntimeEvent,
): StreamEvent | undefined {
  switch (event.type) {
    case 'run_started':
      return {
        type: 'run_started',
        sessionId: event.sessionId,
        runId: event.runId,
      }
    case 'tool_started':
      return {
        type: 'tool_started',
        sessionId: event.sessionId,
        runId: event.runId,
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        input: event.input,
      }
    case 'tool_finished': {
      const output = formatToolOutputPreview(event.result)
      return {
        type: 'tool_finished',
        sessionId: event.sessionId,
        runId: event.runId,
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        isError: event.isError,
        ...(event.durationMs !== undefined
          ? { durationMs: event.durationMs }
          : {}),
        ...(output !== undefined ? { output } : {}),
      }
    }
    case 'message_committed': {
      const role = event.message.role
      if (role !== 'assistant' && role !== 'tool') return undefined
      return {
        type: 'message_committed',
        sessionId: event.sessionId,
        runId: event.runId,
        messageId: event.messageId,
        role,
      }
    }
    case 'run_finished':
      return {
        type: 'run_finished',
        sessionId: event.sessionId,
        runId: event.runId,
      }
    case 'session_reset':
      return {
        type: 'run_finished',
        sessionId: event.sessionId,
        runId: '',
      }
    default:
      return undefined
  }
}

export type SessionStreamDispatcher = {
  enqueueDurable: (sessionId: string, fn: () => Promise<void>) => Promise<void>
  enqueueDelta: (delta: StreamDeltaEvent) => void
  hydrateSession: (
    sessionId: string,
    runId: string,
    fetchBuffered: () => Promise<readonly StreamDeltaEvent[]>,
  ) => Promise<void>
  invalidateSession: (sessionId: string) => void
  dispose: () => void
}

const MAX_BUFFERED_DELTA_BATCH = 512

/**
 * Subscription-scoped per-session serialized stream dispatcher.
 * Preserves exact FIFO order between async durable events and in-memory delta batches,
 * avoids cross-reconnect queue leaks, and verifies current authorization before emitting Lark deltas.
 */
export function createSessionStreamDispatcher(deps: {
  isActive: () => boolean
  resolveChannel: (sessionId: string) => Promise<'local' | 'lark' | undefined>
  isLarkAuthorized: (sessionId: string) => Promise<boolean>
  publish: (event: Event) => void
}): SessionStreamDispatcher {
  let disposed = false
  const tails = new Map<string, Promise<void>>()
  const activeBuckets = new Map<string, StreamDeltaEvent[]>()
  const localConfirmed = new Set<string>()

  const canRun = () => !disposed && deps.isActive()

  const schedule = (sessionId: string, step: () => Promise<void>) => {
    const prev = tails.get(sessionId) ?? Promise.resolve()
    const run = prev.then(() => {
      if (!canRun()) return
      return step()
    })
    const safe = run
      .catch(() => {})
      .finally(() => {
        if (tails.get(sessionId) === safe) tails.delete(sessionId)
      })
    tails.set(sessionId, safe)
    return run
  }

  const resolveAuthorizedChannel = async (
    sessionId: string,
    preferCachedLocal: boolean,
  ): Promise<'local' | 'lark' | undefined> => {
    let channel: 'local' | 'lark' | undefined =
      preferCachedLocal && localConfirmed.has(sessionId) ? 'local' : undefined
    if (!channel) {
      channel = await deps.resolveChannel(sessionId).catch(() => undefined)
      if (!channel || !canRun()) return undefined
      if (channel === 'local') localConfirmed.add(sessionId)
    }
    if (channel === 'lark') {
      const ok = await deps.isLarkAuthorized(sessionId).catch(() => false)
      if (!ok || !canRun()) return undefined
    }
    return channel
  }

  const authorizeAndEmit = async (
    sessionId: string,
    items: readonly StreamDeltaEvent[],
  ) => {
    if (!canRun() || items.length === 0) return
    const channel = await resolveAuthorizedChannel(sessionId, true)
    if (!channel || !canRun()) return
    for (const item of items) {
      const mapped = mapStreamDeltaEvent(item, channel)
      if (mapped) deps.publish(mapped)
    }
  }

  return {
    enqueueDurable: (sessionId, fn) => {
      if (!canRun()) return Promise.resolve()
      activeBuckets.delete(sessionId)
      return schedule(sessionId, fn)
    },
    enqueueDelta: (delta) => {
      if (!canRun()) return
      const existing = activeBuckets.get(delta.sessionId)
      if (existing) {
        if (existing.length < MAX_BUFFERED_DELTA_BATCH) existing.push(delta)
        return
      }
      const bucket = [delta]
      activeBuckets.set(delta.sessionId, bucket)
      void schedule(delta.sessionId, async () => {
        if (activeBuckets.get(delta.sessionId) === bucket) {
          activeBuckets.delete(delta.sessionId)
        }
        await authorizeAndEmit(delta.sessionId, bucket)
      })
    },
    hydrateSession: (sessionId, runId, fetchBuffered) => {
      if (!canRun()) return Promise.resolve()
      activeBuckets.delete(sessionId)
      return schedule(sessionId, async () => {
        if (!canRun()) return
        const channel = await resolveAuthorizedChannel(sessionId, false)
        if (!channel || !canRun()) return
        const deltas = await fetchBuffered().catch(() => [])
        if (!canRun()) return
        const recheck =
          channel === 'lark'
            ? await deps.isLarkAuthorized(sessionId).catch(() => false)
            : true
        if (!recheck || !canRun()) return
        if (runId) {
          deps.publish({
            type: 'stream',
            channel,
            value: { type: 'run_started', sessionId, runId, reset: true },
          })
        }
        for (const item of deltas) {
          const mapped = mapStreamDeltaEvent(item, channel)
          if (mapped) deps.publish(mapped)
        }
      })
    },
    invalidateSession: (sessionId) => {
      localConfirmed.delete(sessionId)
      activeBuckets.delete(sessionId)
    },
    dispose: () => {
      disposed = true
      activeBuckets.clear()
      localConfirmed.clear()
      tails.clear()
    },
  }
}
