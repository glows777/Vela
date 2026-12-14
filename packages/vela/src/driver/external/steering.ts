import type { AgentDriver, DriverTurnRequest } from '../../runtime/driver.ts'
import type { VelaRuntimeEngine } from '../../runtime/runtime.ts'
import { promptInput } from './driver-helpers.ts'
import { type externalTurn, ownsTurn } from './external-turn.ts'
import { type ExternalPeer, withSignal } from './transport.ts'

/** Only hosted peers can consume an existing Runtime inbox row directly. */
export const externalInboxSteers = new WeakMap<
  AgentDriver,
  (
    sessionId: string,
    eventId: string,
    expectedRunId?: string,
  ) => Promise<boolean>
>()

interface SteeringEntry {
  key: string
  lifetime: { signal: AbortSignal }
  ready: Promise<ExternalPeer>
  run?: DriverTurnRequest
  turn?: ReturnType<typeof externalTurn>
  mapping?: { ambiguous: boolean }
}

export function hostedSteering<T extends SteeringEntry>(
  engine: VelaRuntimeEngine,
  entries: Map<string, T>,
  context: (id: string, run: DriverTurnRequest) => { key: string; cwd: string },
  close: (id: string, entry: T, error?: Error) => Promise<void>,
): {
  steer: NonNullable<AgentDriver['steer']>
  steerInbox: (
    id: string,
    eventId: string,
    expectedRunId?: string,
  ) => Promise<boolean>
} {
  async function steerInbox(
    id: string,
    eventId: string,
    expectedRunId?: string,
  ) {
    const entry = entries.get(id)
    const run = entry?.run
    const turn = entry?.turn
    if (
      !run ||
      !turn?.accepting ||
      (expectedRunId && run.runId !== expectedRunId)
    )
      return false
    const row = engine.db.get<{
      source: string
      payload_json: string
      created_at: string
    }>(
      `SELECT source,payload_json,created_at FROM inbox_events WHERE id=? AND session_id=? AND status='pending'`,
      eventId,
      id,
    )
    if (!row) return false
    const item = {
      id: eventId,
      source: row.source,
      wake: true,
      passive: false,
      payload: JSON.parse(row.payload_json),
      createdAt: row.created_at,
    }
    const peer = await entry.ready
    const input = await promptInput(
      engine,
      { ...run, inputs: [item] },
      context(id, run).cwd,
    )
    if (
      entries.get(id) !== entry ||
      entry.turn !== turn ||
      context(id, run).key !== entry.key ||
      !ownsTurn(engine.db, run, peer.id)
    )
      return false
    if (entry.mapping) entry.mapping.ambiguous = true
    try {
      return await withSignal(
        turn.steer(run, input, item),
        entry.lifetime.signal,
      )
    } catch (error) {
      if (turn.uncertain && error instanceof Error)
        await close(id, entry, error)
      throw error
    }
  }
  return {
    steerInbox,
    async steer(id, text, images) {
      const run = entries.get(id)?.run
      if (!run) return false
      const attachments = await Promise.all(
        (images ?? []).map(async (image, index) => {
          const blob = await engine.blobs.storeInbound({
            sessionId: id,
            ...(run.projectId ? { projectId: run.projectId } : {}),
            filename: `image-${index + 1}.${image.mimeType.split('/')[1] || 'png'}`,
            mimeType: image.mimeType,
            bytes: Buffer.from(image.data, 'base64'),
          })
          return {
            blobId: blob.id,
            name: blob.filename,
            mimeType: image.mimeType,
            inlineOnly: true,
          }
        }),
      )
      const { event } = engine.submitPrompt({
        sessionId: id,
        text,
        attachments,
        steerRunId: run.runId,
      })
      await steerInbox(id, event.id, run.runId)
      return true
    },
  }
}
