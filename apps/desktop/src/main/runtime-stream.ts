import type {
  RuntimeEvent,
  StreamDeltaEvent,
  VelaRuntime,
} from '@glows777/vela'
import type { Event, MessageToolCall, StreamEvent } from '../shared/bridge.ts'

const TOOL_OUTPUT_PREVIEW_MAX = 12_000

function clipToolOutput(text: string): string {
  if (text.length <= TOOL_OUTPUT_PREVIEW_MAX) return text
  return `${text.slice(0, TOOL_OUTPUT_PREVIEW_MAX)}\n…(truncated)`
}

function clipToolOutputTail(text: string): string {
  if (text.length <= TOOL_OUTPUT_PREVIEW_MAX) return text
  return `…(truncated)\n${text.slice(text.length - TOOL_OUTPUT_PREVIEW_MAX)}`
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

function formatContentParts(content: readonly unknown[]): string | undefined {
  const parts = content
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
  return parts.length > 0 ? parts.join('\n') : undefined
}

export function parseToolOutputDelta(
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
            ? { text: clipToolOutputTail(text), replace: true }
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
export function formatToolOutputPreview(raw: unknown): string | undefined {
  if (raw == null) return undefined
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
      return clipToolOutput(JSON.stringify(obj.value, null, 2))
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
    if (formatted) return clipToolOutput(formatted)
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
          ...(typeof delta.seq === 'number' ? { seq: delta.seq } : {}),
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
          ...(typeof delta.seq === 'number' ? { seq: delta.seq } : {}),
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
          ...(typeof delta.seq === 'number' ? { seq: delta.seq } : {}),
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
        ...(event.status === 'waiting_human' ? { suspended: true } : {}),
      }
    case 'auto_retry_start':
      return {
        type: 'run_started',
        sessionId: event.sessionId,
        runId: event.runId,
        reset: true,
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

/** Fail-closed check for whether Lark integration is currently enabled on the runtime. */
export async function isLarkChannelEnabled(rt: VelaRuntime): Promise<boolean> {
  try {
    const state = await rt.settings.get()
    return state.lark.enabled
  } catch {
    try {
      const statuses = await rt.channels.list()
      return statuses.find((s) => s.name === 'lark')?.enabled === true
    } catch {
      return false
    }
  }
}

type HydrationTargets = {
  target: (event: Event) => void
  others?: (event: Event) => void
}

export type SessionStreamDispatcher = {
  reserveDurable: (sessionId: string, seq: number) => void
  releaseDurable: (sessionId: string, seq: number) => void
  clearBarriers: () => void
  enqueueDurable: (
    sessionId: string,
    seq: number,
    fn: () => Promise<void>,
  ) => Promise<void>
  enqueueDelta: (delta: StreamDeltaEvent) => void
  hydrateSession: (
    sessionId: string,
    runId: string,
    fetchBuffered: () => Promise<readonly StreamDeltaEvent[]>,
    publishTo?: HydrationTargets,
  ) => Promise<void>
  invalidateSession: (sessionId: string) => void
  dispose: () => void
}

const MAX_BUFFERED_DELTA_BATCH = 512

type DurableBarrier = {
  sessionId: string
  seq: number
  deliver: (fn: () => Promise<void>) => Promise<void>
  cancel: () => void
}

function sameStreamDelta(a: StreamDeltaEvent, b: StreamDeltaEvent): boolean {
  if (a.type !== b.type || a.sessionId !== b.sessionId || a.runId !== b.runId) {
    return false
  }
  if ('delta' in a && 'delta' in b) {
    if (a.delta !== b.delta) return false
    if (a.type === 'tool_output_delta' && b.type === 'tool_output_delta') {
      return a.toolCallId === b.toolCallId && a.toolName === b.toolName
    }
    if ('contentIndex' in a && 'contentIndex' in b) {
      return a.contentIndex === b.contentIndex
    }
    if ('bashId' in a && 'bashId' in b) {
      return a.bashId === b.bashId
    }
    return true
  }
  if (a.type === 'toolcall_end' && b.type === 'toolcall_end') {
    return (
      a.contentIndex === b.contentIndex &&
      a.toolCall.toolCallId === b.toolCall.toolCallId &&
      a.toolCall.toolName === b.toolCall.toolName
    )
  }
  return false
}

function hasDeltaSeq(delta: StreamDeltaEvent): boolean {
  return typeof (delta as { seq?: unknown }).seq === 'number'
}

function lastDeltaSeq(deltas: readonly StreamDeltaEvent[]): number {
  let last = -1
  for (const delta of deltas) {
    const seq = (delta as { seq?: unknown }).seq
    if (typeof seq === 'number' && seq > last) last = seq
  }
  return last
}

function findDeltaOverlap(
  snapshot: readonly StreamDeltaEvent[],
  live: readonly StreamDeltaEvent[],
): number {
  const maxK = Math.min(snapshot.length, live.length)
  for (let k = maxK; k >= 1; k--) {
    let allMatch = true
    const offset = snapshot.length - k
    for (let i = 0; i < k; i++) {
      if (!sameStreamDelta(snapshot[offset + i]!, live[i]!)) {
        allMatch = false
        break
      }
    }
    if (allMatch) return k
  }
  return 0
}

/**
 * Subscription-scoped per-session serialized stream dispatcher.
 * Uses ingress durable barriers so in-flight lookups never allow later deltas to overtake durable
 * lifecycle events, cancels later barriers when catch-up replays earlier events, deduplicates
 * live deltas against buffered snapshots, and verifies fresh ownership on every batch.
 *
 * Delta cursor state belongs to one dispatcher. A reconnect creates a new runtime and a new
 * dispatcher (`host.ts`), so a restarted daemon's low `seq` values are applied instead of being
 * filtered against a cursor from the previous instance.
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
  const hydratingLive = new Map<string, StreamDeltaEvent[]>()
  const lastSeenSeq = new Map<string, number>()
  const barriers = new Map<string, DurableBarrier>()

  const canRun = () => !disposed && deps.isActive()
  const keyOf = (sessionId: string, seq: number) => `${sessionId}#${seq}`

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
  ): Promise<'local' | 'lark' | undefined> => {
    const channel = await deps.resolveChannel(sessionId).catch(() => undefined)
    if (!channel || !canRun()) return undefined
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
    const channel = await resolveAuthorizedChannel(sessionId)
    if (!channel || !canRun()) return
    for (const item of items) {
      const mapped = mapStreamDeltaEvent(item, channel)
      if (mapped) deps.publish(mapped)
    }
  }

  const coalesceIntoBucket = (
    bucket: StreamDeltaEvent[],
    delta: StreamDeltaEvent,
  ): boolean => {
    const last = bucket.at(-1)
    if (
      last &&
      last.runId === delta.runId &&
      ((last.type === 'text_delta' && delta.type === 'text_delta') ||
        (last.type === 'thinking_delta' && delta.type === 'thinking_delta'))
    ) {
      const seq =
        typeof last.seq === 'number' && typeof delta.seq === 'number'
          ? Math.max(last.seq, delta.seq)
          : (delta.seq ?? last.seq)
      bucket[bucket.length - 1] = {
        ...last,
        delta: last.delta + delta.delta,
        seq,
      }
      return true
    }
    if (bucket.length < MAX_BUFFERED_DELTA_BATCH) {
      bucket.push(delta)
      return true
    }
    return false
  }

  const clearLaterBarriers = (sessionId: string, seq: number) => {
    for (const entry of [...barriers.values()]) {
      if (entry.sessionId === sessionId && entry.seq > seq) {
        entry.cancel()
      }
    }
  }

  return {
    reserveDurable: (sessionId, seq) => {
      if (!canRun()) return
      hydratingLive.delete(sessionId)
      const key = keyOf(sessionId, seq)
      if (barriers.has(key)) return
      activeBuckets.delete(sessionId)

      let settleReady!: (fn: (() => Promise<void>) | undefined) => void
      const ready = new Promise<(() => Promise<void>) | undefined>(
        (resolve) => {
          settleReady = resolve
        },
      )
      let resolveResult!: () => void
      let rejectResult!: (err: unknown) => void
      const result = new Promise<void>((resolve, reject) => {
        resolveResult = resolve
        rejectResult = reject
      })
      let delivered = false

      const barrier: DurableBarrier = {
        sessionId,
        seq,
        deliver: (fn) => {
          if (delivered) return schedule(sessionId, fn)
          delivered = true
          barriers.delete(key)
          settleReady(fn)
          return result
        },
        cancel: () => {
          if (delivered) return
          delivered = true
          barriers.delete(key)
          settleReady(undefined)
          resolveResult()
        },
      }
      barriers.set(key, barrier)
      void schedule(sessionId, async () => {
        const fn = await ready
        barriers.delete(key)
        if (!fn || !canRun()) {
          resolveResult()
          return
        }
        try {
          await fn()
          resolveResult()
        } catch (err) {
          rejectResult(err)
        }
      })
    },
    releaseDurable: (sessionId, seq) => {
      barriers.get(keyOf(sessionId, seq))?.cancel()
    },
    clearBarriers: () => {
      for (const barrier of [...barriers.values()]) barrier.cancel()
      barriers.clear()
    },
    enqueueDurable: (sessionId, seq, fn) => {
      if (!canRun()) return Promise.resolve()
      hydratingLive.delete(sessionId)
      const key = keyOf(sessionId, seq)
      const barrier = barriers.get(key)
      if (barrier) return barrier.deliver(fn)
      // Replay/catch-up events must not sit behind barriers reserved for later seq numbers.
      clearLaterBarriers(sessionId, seq)
      activeBuckets.delete(sessionId)
      return schedule(sessionId, fn)
    },
    enqueueDelta: (delta) => {
      if (!canRun()) return
      const seq = (delta as { seq?: unknown }).seq
      if (typeof seq === 'number') {
        const watermark = lastSeenSeq.get(delta.sessionId) ?? -1
        if (seq <= watermark) return
        lastSeenSeq.set(delta.sessionId, seq)
      }
      const captured = hydratingLive.get(delta.sessionId)
      if (captured) {
        captured.push(delta)
        return
      }
      const existing = activeBuckets.get(delta.sessionId)
      if (existing && coalesceIntoBucket(existing, delta)) return
      if (existing) activeBuckets.delete(delta.sessionId)
      const bucket = [delta]
      activeBuckets.set(delta.sessionId, bucket)
      void schedule(delta.sessionId, async () => {
        if (activeBuckets.get(delta.sessionId) === bucket) {
          activeBuckets.delete(delta.sessionId)
        }
        await authorizeAndEmit(delta.sessionId, bucket)
      })
    },
    hydrateSession: (sessionId, runId, fetchBuffered, publishTo) => {
      if (!canRun()) return Promise.resolve()
      activeBuckets.delete(sessionId)
      return schedule(sessionId, async () => {
        if (!canRun()) return
        const channel = await resolveAuthorizedChannel(sessionId)
        if (!channel || !canRun()) return
        const captured: StreamDeltaEvent[] = []
        hydratingLive.set(sessionId, captured)
        let deltas: readonly StreamDeltaEvent[] = []
        try {
          deltas = await fetchBuffered().catch(() => [])
        } finally {
          if (hydratingLive.get(sessionId) === captured) {
            hydratingLive.delete(sessionId)
          }
        }
        if (!canRun()) return
        const stillChannel = await resolveAuthorizedChannel(sessionId)
        if (stillChannel !== channel || !canRun()) return

        // Buffered frames and live frames share one per-session cursor. Drop the captured prefix
        // the snapshot already covers; the text-overlap fallback only serves frames without one.
        const useSeq = deltas.every(hasDeltaSeq) && captured.every(hasDeltaSeq)
        const overlap = useSeq ? 0 : findDeltaOverlap(deltas, captured)
        const bufferedSeq = useSeq ? lastDeltaSeq(deltas) : -1
        const liveTail = useSeq
          ? captured.filter((item) => item.seq > bufferedSeq)
          : captured.slice(overlap)
        const maxHydratedSeq = Math.max(
          lastSeenSeq.get(sessionId) ?? -1,
          lastDeltaSeq(deltas),
          lastDeltaSeq(liveTail),
        )
        if (maxHydratedSeq >= 0) {
          lastSeenSeq.set(sessionId, maxHydratedSeq)
        }
        const targetPublish = publishTo?.target ?? deps.publish
        if (runId) {
          targetPublish({
            type: 'stream',
            channel,
            value: { type: 'run_started', sessionId, runId, reset: true },
          })
        }
        for (const item of deltas) {
          const mapped = mapStreamDeltaEvent(item, channel)
          if (mapped) targetPublish(mapped)
        }
        for (const item of liveTail) {
          const mapped = mapStreamDeltaEvent(item, channel)
          if (mapped) targetPublish(mapped)
        }
        // Only here is the replay over: the deltas captured while fetching are the tail of the same
        // text the buffer held, so marking the boundary before them made the renderer treat the
        // tail as fresh and stop recognising the replayed answer (#626).
        if (runId) {
          targetPublish({
            type: 'stream',
            channel,
            value: { type: 'replay_end', sessionId, runId },
          })
        }
        if (publishTo?.others && captured.length > 0) {
          for (const item of captured) {
            const mapped = mapStreamDeltaEvent(item, channel)
            if (mapped) publishTo.others(mapped)
          }
        }
      })
    },
    invalidateSession: (sessionId) => {
      activeBuckets.delete(sessionId)
      hydratingLive.delete(sessionId)
      lastSeenSeq.delete(sessionId)
      for (const barrier of [...barriers.values()]) {
        if (barrier.sessionId === sessionId) barrier.cancel()
      }
    },
    dispose: () => {
      disposed = true
      activeBuckets.clear()
      hydratingLive.clear()
      lastSeenSeq.clear()
      for (const barrier of [...barriers.values()]) barrier.cancel()
      barriers.clear()
      tails.clear()
    },
  }
}
