import type { StreamDeltaEvent } from '@glows777/vela'
import type { Event } from '../shared/bridge.ts'
import { mapStreamDeltaEvent } from './runtime-stream.ts'

type HydrationTargets = {
  target: (event: Event) => void
  others?: (event: Event) => void
}

export type SessionStreamDispatcher = {
  reserveDurable: (sessionId: string, seq: number) => void
  releaseDurable: (sessionId: string, seq: number) => void
  clearBarriers: () => void
  /**
   * Captures the per-session delta cursor a `message_committed` covers, from the live ingress path
   * only (`onIngress`). A commit listed during reconnect catch-up never reaches live ingress and
   * therefore has no boundary: delivery must not infer one from the cursor it happens to see, or a
   * later live step's delta would be treated as already committed (#625).
   */
  noteCommitIngress: (
    sessionId: string,
    runId: string,
    eventSeq: number,
    assistantMessageId?: string,
  ) => void
  /** The boundary captured at live ingress for the commit observed last on this run. */
  commitDeltaSeq: (sessionId: string, runId: string) => number | undefined
  /**
   * The boundary captured at live ingress for one specific commit event. Two commits of the same
   * run can reach ingress before the first is dispatched, so the frame being published must use its
   * own event's boundary, not the run's latest.
   */
  commitBoundary: (sessionId: string, eventSeq: number) => number | undefined
  /**
   * Marks a commit's boundary as delivered to the page. Hydration only discards snapshots covered
   * by delivered commits, so a commit still queued cannot hide the step it belongs to.
   */
  noteCommitDelivered: (
    sessionId: string,
    runId: string,
    eventSeq: number,
  ) => void
  enqueueDurable: (
    sessionId: string,
    seq: number,
    fn: () => Promise<void>,
  ) => Promise<void>
  /** Appends a non-durable task to the session's serialized tail. */
  enqueueTask: (sessionId: string, fn: () => Promise<void>) => Promise<void>
  /** Resolves once everything currently queued for the session has run. */
  settle: (sessionId: string) => Promise<void>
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
  // Frames that both carry a cursor are the same frame only when the cursor matches: a fresh step
  // can repeat an earlier step's payload exactly, and text alone would call them equal (#625).
  const aSeq = (a as { seq?: unknown }).seq
  const bSeq = (b as { seq?: unknown }).seq
  if (typeof aSeq === 'number' && typeof bSeq === 'number' && aSeq !== bSeq) {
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
  // While a hydration read is in flight, live frames are captured for replay. If a durable event
  // is reserved or enqueued first, capture stops and `queuedFrom` records the first cursor that is
  // instead queued behind that event on the session tail.
  const hydratingLive = new Map<
    string,
    {
      frames: StreamDeltaEvent[]
      queuedFrom?: number
      /** A commit of this run claimed the tail while the read was in flight. */
      coveredByCommit?: boolean
    }
  >()
  // Queued batches keep this reference until publication. Live assistant commit ingress can
  // identify their step even while an earlier host task is still resolving its session.
  const openSteps = new Map<string, { runId: string; messageId?: string }>()
  const lastSeenSeq = new Map<string, number>()
  const commitSeqByEvent = new Map<string, number>()
  const lastCommitEventByRun = new Map<string, number>()
  const deliveredCommitSeqByRun = new Map<string, number>()
  const hydratedThroughSeq = new Map<string, number>()
  const barriers = new Map<string, DurableBarrier>()

  const canRun = () => !disposed && deps.isActive()
  const keyOf = (sessionId: string, seq: number) => `${sessionId}#${seq}`
  const runKeyOf = (sessionId: string, runId: string) =>
    `${sessionId}\u0000${runId}`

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

  const dropHydratedFrames = (
    sessionId: string,
    frames: readonly StreamDeltaEvent[],
  ): readonly StreamDeltaEvent[] => {
    const through = hydratedThroughSeq.get(sessionId)
    if (through === undefined) return frames
    return frames.filter((item) => {
      const seq = (item as { seq?: unknown }).seq
      return typeof seq !== 'number' || seq > through
    })
  }

  /** Stops capturing live frames for hydration after a durable event claims the tail. */
  const stopHydrationCapture = (sessionId: string) => {
    const capture = hydratingLive.get(sessionId)
    if (capture) {
      capture.queuedFrom ??= (lastSeenSeq.get(sessionId) ?? -1) + 1
      hydratingLive.delete(sessionId)
    }
  }

  /**
   * A commit claiming the tail during hydration covers every frame captured so far: they belong to
   * the step it closes. The commit frame (or its history row) represents that step, so replaying
   * the frames first would paint it beside the row until the commit clears it (#625).
   */
  const markCommitDuringHydration = (sessionId: string) => {
    const capture = hydratingLive.get(sessionId)
    if (capture) capture.coveredByCommit = true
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
    step: { runId: string; messageId?: string } | undefined,
  ) => {
    if (!canRun() || items.length === 0) return
    const channel = await resolveAuthorizedChannel(sessionId)
    if (!channel || !canRun()) return
    for (const item of items) {
      const mapped = mapStreamDeltaEvent(
        item,
        channel,
        channel === 'lark' ? step?.messageId : undefined,
      )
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
      stopHydrationCapture(sessionId)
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
    noteCommitIngress: (sessionId, runId, eventSeq, assistantMessageId) => {
      if (!canRun()) return
      markCommitDuringHydration(sessionId)
      const key = keyOf(sessionId, eventSeq)
      if (!commitSeqByEvent.has(key)) {
        const step = openSteps.get(sessionId)
        if (assistantMessageId && step?.runId === runId) {
          step.messageId = assistantMessageId
          openSteps.delete(sessionId)
        }
        // Live ingress sees the commit before a later step's deltas arrive, so this is the cursor it
        // actually covers. It is never reconstructed at delivery time.
        commitSeqByEvent.set(key, lastSeenSeq.get(sessionId) ?? 0)
      }
      lastCommitEventByRun.set(runKeyOf(sessionId, runId), eventSeq)
    },
    commitDeltaSeq: (sessionId, runId) => {
      const eventSeq = lastCommitEventByRun.get(runKeyOf(sessionId, runId))
      if (eventSeq === undefined) return undefined
      return commitSeqByEvent.get(keyOf(sessionId, eventSeq))
    },
    commitBoundary: (sessionId, eventSeq) =>
      commitSeqByEvent.get(keyOf(sessionId, eventSeq)),
    noteCommitDelivered: (sessionId, runId, eventSeq) => {
      const watermark = commitSeqByEvent.get(keyOf(sessionId, eventSeq))
      if (watermark === undefined) return
      const key = runKeyOf(sessionId, runId)
      const prev = deliveredCommitSeqByRun.get(key)
      deliveredCommitSeqByRun.set(
        key,
        prev === undefined ? watermark : Math.max(prev, watermark),
      )
    },
    enqueueDurable: (sessionId, seq, fn) => {
      if (!canRun()) return Promise.resolve()
      stopHydrationCapture(sessionId)
      const key = keyOf(sessionId, seq)
      const barrier = barriers.get(key)
      if (barrier) return barrier.deliver(fn)
      // Replay/catch-up events must not sit behind barriers reserved for later seq numbers.
      clearLaterBarriers(sessionId, seq)
      activeBuckets.delete(sessionId)
      return schedule(sessionId, fn)
    },
    enqueueTask: (sessionId, fn) => {
      if (!canRun()) return Promise.resolve()
      return schedule(sessionId, fn)
    },
    settle: (sessionId) => tails.get(sessionId) ?? Promise.resolve(),
    enqueueDelta: (delta) => {
      if (!canRun()) return
      const seq = (delta as { seq?: unknown }).seq
      if (typeof seq === 'number') {
        const watermark = lastSeenSeq.get(delta.sessionId) ?? -1
        if (seq <= watermark) return
        lastSeenSeq.set(delta.sessionId, seq)
      }
      const capture = hydratingLive.get(delta.sessionId)
      if (capture) {
        capture.frames.push(delta)
        return
      }
      const existing = activeBuckets.get(delta.sessionId)
      if (
        existing &&
        existing[0]?.runId === delta.runId &&
        coalesceIntoBucket(existing, delta)
      )
        return
      if (existing) activeBuckets.delete(delta.sessionId)
      const bucket = [delta]
      let step = openSteps.get(delta.sessionId)
      if (delta.runId && step?.runId !== delta.runId) {
        step = { runId: delta.runId }
        openSteps.set(delta.sessionId, step)
      }
      activeBuckets.set(delta.sessionId, bucket)
      void schedule(delta.sessionId, async () => {
        if (activeBuckets.get(delta.sessionId) === bucket) {
          activeBuckets.delete(delta.sessionId)
        }
        await authorizeAndEmit(
          delta.sessionId,
          dropHydratedFrames(delta.sessionId, bucket),
          step,
        )
      })
    },
    hydrateSession: (sessionId, runId, fetchBuffered, publishTo) => {
      if (!canRun()) return Promise.resolve()
      return schedule(sessionId, async () => {
        if (!canRun()) return
        const channel = await resolveAuthorizedChannel(sessionId)
        if (!channel || !canRun()) return
        // Frames already queued on the tail were never published; keep them with the live frames
        // captured during hydration so each window receives them exactly once.
        const capture: {
          frames: StreamDeltaEvent[]
          queuedFrom?: number
          coveredByCommit?: boolean
        } = { frames: [] }
        const pending = activeBuckets.get(sessionId)
        if (pending?.length) {
          activeBuckets.delete(sessionId)
          capture.frames.push(...pending)
        }
        hydratingLive.set(sessionId, capture)
        let deltas: readonly StreamDeltaEvent[] = []
        let cleared = false
        try {
          deltas = await fetchBuffered().catch(() => [])
          if (deltas.length > 0 && canRun()) {
            // The first read can be superseded while it is in flight: a step commits, the runtime
            // clears the buffer, and the next step is already buffered. Ask once more and treat
            // the newest snapshot as the active step rather than dropping the first and hoping a
            // delta follows (#625).
            const fresh = await fetchBuffered().catch(() => undefined)
            if (fresh !== undefined) {
              const firstLast = deltas.at(-1)!
              if (!fresh.some((item) => sameStreamDelta(item, firstLast))) {
                cleared = fresh.length === 0
                deltas = fresh
              } else if (lastDeltaSeq(fresh) > lastDeltaSeq(deltas)) {
                deltas = fresh
              }
            }
          }
        } finally {
          if (hydratingLive.get(sessionId) === capture) {
            hydratingLive.delete(sessionId)
          }
        }
        if (!canRun()) return
        const stillChannel = await resolveAuthorizedChannel(sessionId)
        if (stillChannel !== channel || !canRun()) return

        // Buffered frames and live frames share one per-session cursor. Drop the captured prefix
        // the snapshot already covers; the text-overlap fallback only serves frames without one.
        const captured = capture.frames
        const useSeq = deltas.every(hasDeltaSeq) && captured.every(hasDeltaSeq)
        const overlap = useSeq ? 0 : findDeltaOverlap(deltas, captured)
        const bufferedSeq = useSeq ? lastDeltaSeq(deltas) : -1
        const commitSeq = runId
          ? deliveredCommitSeqByRun.get(runKeyOf(sessionId, runId))
          : undefined
        // Frames at or above `queuedFrom` arrived after a durable event claimed the tail, so they
        // are queued behind it and will be published in that order. Replaying them here would put
        // the next step ahead of the commit that precedes it, and the commit would then clear it.
        const queuedFrom = capture.queuedFrom
        const coveredByCommit = capture.coveredByCommit === true
        const replay =
          cleared || coveredByCommit
            ? []
            : deltas.filter((item) => {
                const seq = (item as { seq?: unknown }).seq
                if (typeof seq !== 'number') return true
                if (commitSeq !== undefined && seq <= commitSeq) return false
                if (queuedFrom !== undefined && seq >= queuedFrom) return false
                return true
              })
        const liveTail = coveredByCommit
          ? []
          : useSeq
            ? captured.filter(
                (item) =>
                  item.seq > bufferedSeq && item.seq > (commitSeq ?? -1),
              )
            : captured.slice(overlap)
        const maxHydratedSeq = Math.max(
          lastSeenSeq.get(sessionId) ?? -1,
          bufferedSeq,
          lastDeltaSeq(replay),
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
        for (const item of replay) {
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
        // Everything hydration actually published is now on screen exactly once. A claimed frame's
        // own queued task must not repaint it; frames the queue still holds (at or above
        // `queuedFrom`) are deliberately not covered here, so they reach every window in order.
        const through = Math.max(
          lastDeltaSeq(replay),
          lastDeltaSeq(liveTail),
          lastDeltaSeq(captured),
        )
        if (through >= 0) {
          const prev = hydratedThroughSeq.get(sessionId) ?? -1
          hydratedThroughSeq.set(sessionId, Math.max(prev, through))
        }
      })
    },
    invalidateSession: (sessionId) => {
      activeBuckets.delete(sessionId)
      hydratingLive.delete(sessionId)
      openSteps.delete(sessionId)
      lastSeenSeq.delete(sessionId)
      hydratedThroughSeq.delete(sessionId)
      for (const key of commitSeqByEvent.keys()) {
        if (key.startsWith(`${sessionId}#`)) commitSeqByEvent.delete(key)
      }
      for (const key of lastCommitEventByRun.keys()) {
        if (key.startsWith(`${sessionId}\u0000`))
          lastCommitEventByRun.delete(key)
      }
      for (const key of deliveredCommitSeqByRun.keys()) {
        if (key.startsWith(`${sessionId}\u0000`))
          deliveredCommitSeqByRun.delete(key)
      }
      for (const barrier of [...barriers.values()]) {
        if (barrier.sessionId === sessionId) barrier.cancel()
      }
    },
    dispose: () => {
      disposed = true
      activeBuckets.clear()
      hydratingLive.clear()
      openSteps.clear()
      lastSeenSeq.clear()
      commitSeqByEvent.clear()
      lastCommitEventByRun.clear()
      deliveredCommitSeqByRun.clear()
      hydratedThroughSeq.clear()
      for (const barrier of [...barriers.values()]) barrier.cancel()
      barriers.clear()
      tails.clear()
    },
  }
}
