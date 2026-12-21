import type {
  LiveTurnPatch,
  LiveTurnPatchEvent,
  LiveTurnSnapshot,
  LiveTurnState,
} from '@glows777/vela'
import type { Event } from '../shared/bridge.ts'
import type {
  LiveTurnDeltaOpDto,
  LiveTurnPatchDto,
  LiveTurnSnapshotDto,
} from '../shared/stream-event.ts'
import { extractToolMcpApp } from './artifacts/mcp-tool-meta.ts'
import { outputBlocks, sourcePart } from './output-image-parts.ts'
import {
  clipToolInput,
  formatToolOutputPreview,
  parseToolOutputDelta,
} from './runtime-stream.ts'

type HydrationTargets = {
  target: (event: Event) => void
  others?: (event: Event) => void
}

export type SessionStreamDispatcher = {
  enqueueDurable: (
    sessionId: string,
    seq: number,
    fn: () => Promise<void>,
  ) => Promise<void>
  /** Appends a non-durable task to the session's serialized tail. */
  enqueueTask: (sessionId: string, fn: () => Promise<void>) => Promise<void>
  /** Resolves once everything currently queued for the session has run. */
  settle: (sessionId: string) => Promise<void>
  applyLiveStatePatch: (
    event: LiveTurnPatchEvent,
    resync: () => Promise<LiveTurnState | undefined>,
  ) => void
  hydrateFromLiveState: (
    sessionId: string,
    state: LiveTurnState,
    publishTo?: HydrationTargets,
  ) => Promise<void>
  /** Applies a reset on the durable tail, or discards state after an immediate deletion. */
  invalidateSession: (sessionId: string, reason?: 'deleted') => void
  dispose: () => void
}

function mapLiveTurnSnapshot(snapshot: LiveTurnSnapshot): LiveTurnSnapshotDto {
  return {
    ...snapshot,
    blocks: snapshot.blocks.map((b) => ({ ...b })),
    tools: snapshot.tools.map(({ details, result, finishSeq, ...rest }) => {
      const resultBlocks =
        result !== undefined
          ? outputBlocks(
              result,
              rest.isError ? undefined : rest.name,
              (item) => ({
                kind: 'event',
                seq: finishSeq ?? snapshot.durableThroughSeq,
                runId: snapshot.runId,
                callId: rest.id,
                item,
              }),
            )
          : undefined
      const output =
        resultBlocks !== undefined
          ? undefined
          : result !== undefined
            ? (formatToolOutputPreview(result) ?? rest.output)
            : rest.output
      const mcpApp = rest.isError
        ? undefined
        : extractToolMcpApp(rest.name, details)
      return {
        ...rest,
        ...(rest.input !== undefined
          ? { input: clipToolInput(rest.input) }
          : {}),
        ...(output !== undefined ? { output } : {}),
        ...(resultBlocks ? { resultBlocks } : {}),
        ...(mcpApp ? { mcpApp } : {}),
      }
    }),
  }
}

function mapLiveTurnPatch(patch: LiveTurnPatch): LiveTurnPatchDto {
  switch (patch.kind) {
    case 'deltas':
      return {
        kind: 'deltas',
        runId: patch.runId,
        ops: patch.ops.flatMap<LiveTurnDeltaOpDto>((op) => {
          if (op.kind === 'toolcall_end') {
            return [{ ...op, input: clipToolInput(op.input) }]
          }
          if (op.kind === 'tool_output_delta') {
            const parsed = parseToolOutputDelta(op.delta)
            if (!parsed) return []
            return [
              {
                ...op,
                delta: parsed.text,
                ...(op.replace || parsed.replace ? { replace: true } : {}),
              },
            ]
          }
          return [op]
        }),
      }
    case 'tool_started':
      return {
        ...patch,
        ...(patch.input !== undefined
          ? { input: clipToolInput(patch.input) }
          : {}),
      }
    case 'tool_finished': {
      const resultBlocks = outputBlocks(
        patch.result,
        patch.isError ? undefined : patch.toolName,
        (item) => ({
          kind: 'event',
          seq: patch.seq,
          runId: patch.runId,
          callId: patch.toolCallId,
          item,
        }),
      )
      const output = resultBlocks
        ? undefined
        : formatToolOutputPreview(patch.result)
      const mcpApp = patch.isError
        ? undefined
        : extractToolMcpApp(patch.toolName, patch.details)
      return {
        kind: 'tool_finished',
        runId: patch.runId,
        toolCallId: patch.toolCallId,
        toolName: patch.toolName,
        isError: patch.isError,
        ...(patch.durationMs !== undefined
          ? { durationMs: patch.durationMs }
          : {}),
        ...(output !== undefined ? { output } : {}),
        ...(resultBlocks ? { resultBlocks } : {}),
        ...(mcpApp ? { mcpApp } : {}),
      }
    }
    case 'tool_committed': {
      const toolImages = (patch.toolOutputs ?? []).flatMap(
        ({ toolCallId, output }, index) => {
          const refs = sourcePart(undefined, patch.messageId, index)
          const resultBlocks = outputBlocks(output, undefined, (item) => ({
            kind: 'message',
            ...refs,
            callId: toolCallId,
            item,
          }))
          return resultBlocks ? [{ toolCallId, resultBlocks }] : []
        },
      )
      return {
        kind: 'tool_committed',
        runId: patch.runId,
        messageId: patch.messageId,
        ...(toolImages.length > 0 ? { toolImages } : {}),
      }
    }
    default:
      return patch
  }
}

/**
 * Subscription-scoped per-session serialized stream dispatcher.
 * Relays daemon-projected `LiveTurnPatchEvent` and `LiveTurnState` snapshots strictly in
 * revision order (`baseRevision === state.revision` to apply; gap triggers `getLiveState`
 * resync; `revision <= state.revision` is a no-op) with live channel authorization.
 */
export function createSessionStreamDispatcher(deps: {
  isActive: () => boolean
  resolveChannel: (sessionId: string) => Promise<'local' | 'lark' | undefined>
  isLarkAuthorized: (sessionId: string) => Promise<boolean>
  publish: (event: Event) => void
}): SessionStreamDispatcher {
  let disposed = false
  const tails = new Map<string, Promise<void>>()
  const revisionBySession = new Map<string, number>()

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
  ): Promise<'local' | 'lark' | undefined> => {
    const channel = await deps.resolveChannel(sessionId).catch(() => undefined)
    if (!channel || !canRun()) return undefined
    if (channel === 'lark') {
      const ok = await deps.isLarkAuthorized(sessionId).catch(() => false)
      if (!ok || !canRun()) return undefined
    }
    return channel
  }

  const emitSnapshot = async (
    sessionId: string,
    state: LiveTurnState,
    emitTo: (event: Event) => void,
  ) => {
    const channel = await resolveAuthorizedChannel(sessionId)
    if (!channel || !canRun()) return
    emitTo({
      type: 'stream',
      channel,
      value: {
        type: 'live_turn_snapshot',
        sessionId,
        revision: state.revision,
        durableThroughSeq: state.durableThroughSeq,
        liveTurn: state.liveTurn ? mapLiveTurnSnapshot(state.liveTurn) : null,
      },
    })
  }

  return {
    enqueueDurable: (sessionId, _seq, fn) => {
      if (!canRun()) return Promise.resolve()
      return schedule(sessionId, fn)
    },
    enqueueTask: (sessionId, fn) => {
      if (!canRun()) return Promise.resolve()
      return schedule(sessionId, fn)
    },
    settle: (sessionId) => tails.get(sessionId) ?? Promise.resolve(),
    applyLiveStatePatch: (event, resync) => {
      if (!canRun()) return
      const { sessionId } = event
      void schedule(sessionId, async () => {
        const known = revisionBySession.get(sessionId) ?? 0
        if (event.revision <= known) return
        if (event.baseRevision > known) {
          const fresh = await resync().catch(() => undefined)
          if (!fresh || !canRun()) return
          const latest = revisionBySession.get(sessionId) ?? 0
          if (fresh.revision <= latest) return
          revisionBySession.set(sessionId, fresh.revision)
          await emitSnapshot(sessionId, fresh, deps.publish)
          return
        }
        revisionBySession.set(sessionId, event.revision)
        const channel = await resolveAuthorizedChannel(sessionId)
        if (!channel || !canRun()) return
        deps.publish({
          type: 'stream',
          channel,
          value: {
            type: 'live_turn_patch',
            sessionId,
            baseRevision: event.baseRevision,
            revision: event.revision,
            durableThroughSeq: event.durableThroughSeq,
            patch: mapLiveTurnPatch(event.patch),
          },
        })
      })
    },
    hydrateFromLiveState: (sessionId, state, publishTo) => {
      if (!canRun()) return Promise.resolve()
      return schedule(sessionId, async () => {
        const known = revisionBySession.get(sessionId) ?? 0
        if (state.revision < known) return
        if (!publishTo?.target && known > 0 && state.revision === known) return
        revisionBySession.set(sessionId, state.revision)
        const targetPublish = publishTo?.target ?? deps.publish
        await emitSnapshot(sessionId, state, targetPublish)
      })
    },
    invalidateSession: (sessionId, reason) => {
      if (reason === 'deleted') {
        revisionBySession.delete(sessionId)
      }
    },
    dispose: () => {
      disposed = true
      revisionBySession.clear()
      tails.clear()
    },
  }
}
