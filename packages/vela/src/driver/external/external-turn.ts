import type { VelaDatabase } from '../../db/index.ts'
import {
  type DriverTurnRequest,
  type DriverTurnResult,
  LostRunOwnershipError,
} from '../../runtime/driver.ts'
import { nativeBinding, saveBinding } from './native-session.ts'
import { projectInput, projectResult } from './projection.ts'
import type {
  ExternalPeer,
  ExternalPrompt,
  NativeResult,
  NativeToolUpdate,
} from './transport.ts'

export class UncertainDeliveryError extends Error {}

export function deliveryAttempted(run: DriverTurnRequest, native: boolean) {
  return run.inputs.some(({ payload }) => {
    const decision = payload.nativeDecision as
      | { attempted?: boolean }
      | undefined
    return payload.externalSendId || (native && decision?.attempted)
  })
}

export function ownsTurn(
  db: VelaDatabase,
  run: DriverTurnRequest,
  nativeId: string,
) {
  return (
    !run.abortSignal.aborted &&
    db.open &&
    Boolean(
      db.get(
        `SELECT 1 FROM runs r JOIN sessions s ON s.id=r.session_id
    WHERE r.id=? AND r.owner_token=? AND r.status='running' AND s.id=? AND s.driver=r.driver
    AND s.external_session_id=? AND NOT EXISTS(SELECT 1 FROM kv_meta WHERE key=?)`,
        run.runId,
        run.ownerToken,
        run.sessionId,
        nativeId,
        `stop_requested:${run.runId}`,
      ),
    )
  )
}

/** One transport prompt, including all its steers and live approval resumptions. */
export function externalTurn(
  db: VelaDatabase,
  driver: string,
  peer: ExternalPeer,
  native: boolean,
  active: () => DriverTurnRequest | undefined,
) {
  const outstanding = new Map<string, ExternalPrompt>()
  const seen = new Set<string>()
  const pending = new Set<Promise<boolean>>()
  const tools = new Map<string, NativeToolUpdate>()
  let thinking = ''
  let reasoning = false
  let accepting = false
  let uncertain = false
  function current() {
    const run = active()
    if (!run || !ownsTurn(db, run, peer.id)) return
    return run
  }
  function activity(value: boolean) {
    const run = current()
    if (!run || reasoning === value) return
    reasoning = value
    run.onDelta({
      type: 'reasoning_state',
      sessionId: run.sessionId,
      runId: run.runId,
      active: value,
    })
  }
  function mark(run: DriverTurnRequest, input: ExternalPrompt) {
    if (!ownsTurn(db, run, peer.id)) throw new LostRunOwnershipError(run.runId)
    for (const id of input.inputIds) {
      const saved = db.run(
        `UPDATE inbox_events SET payload_json=json_set(payload_json,'$.externalSendId',?)
       WHERE id=? AND session_id=? AND run_id=? AND status='processing' AND json_extract(payload_json,'$.externalSendId') IS NULL`,
        input.id,
        id,
        run.sessionId,
        run.runId,
      )
      if (!saved.changes)
        throw Error(
          'External input delivery was already attempted or ownership changed',
        )
    }
    if (native) {
      const binding = nativeBinding(db, run.sessionId, peer.id)
      saveBinding(db, run.sessionId, { ...binding, history: 'uncertain' })
    }
    outstanding.set(input.id, input)
  }
  function project(result: NativeResult, final: boolean): DriverTurnResult {
    const run = current()
    if (!run) throw Error('Received a result outside the active external turn')
    const completed = result.status === 'completed'
    let beforeId: string | undefined
    if (native && completed) {
      const { resultId, inputIds } = result
      if (!resultId?.trim() || !inputIds?.length)
        throw Error('Missing native result identity or input coverage')
      if (seen.has(resultId)) {
        if (final)
          throw Error('Repeated intermediate result cannot finish a run')
        return result
      }
      if (
        new Set(inputIds).size !== inputIds.length ||
        inputIds.some((id) => !outstanding.has(id))
      )
        throw Error('Native result does not match outstanding inputs')
      const first = outstanding.get(inputIds[0]!)!
      if (inputIds.length === 1 && first.inputIds.length === 1)
        beforeId = `external-input-${first.inputIds[0]}`
      for (const id of inputIds) outstanding.delete(id)
      seen.add(resultId)
    }
    const missing = native && final && completed && outstanding.size > 0
    const outcome = projectResult(
      db,
      run,
      result,
      driver,
      peer.id,
      thinking,
      [...tools.values()],
      native ? { final: final && !missing, beforeId } : undefined,
    )
    tools.clear()
    thinking = ''
    if (missing)
      return {
        status: 'interrupted',
        error:
          'Native turn ended before all accepted inputs were answered. Check session history before retrying.',
      }
    return outcome
  }
  function tool(update: NativeToolUpdate) {
    const run = current()
    if (!run) return
    const previous = tools.get(update.id)
    const item = {
      ...previous,
      ...Object.fromEntries(
        Object.entries(update).filter(([, v]) => v != null),
      ),
      id: update.id,
      name: update.name || previous?.name || 'Tool',
    }
    tools.set(update.id, item)
    if (!previous)
      run.onEvent({
        type: 'tool_started',
        runId: run.runId,
        toolCallId: item.id,
        toolName: item.name,
        input: item.input ?? {},
      })
    if (update.status === 'completed' || update.status === 'failed')
      run.onEvent({
        type: 'tool_finished',
        runId: run.runId,
        toolCallId: item.id,
        toolName: item.name,
        isError: update.status === 'failed',
        result: item.output,
        details: item.content,
      })
  }
  return {
    get accepting() {
      return accepting
    },
    get uncertain() {
      return uncertain
    },
    async prompt(input: ExternalPrompt) {
      const run = current()
      if (!run) throw Error('External prompt is no longer active')
      db.transaction(() => {
        projectInput(db, run)
        mark(run, input)
      })
      accepting = true
      try {
        return await peer.prompt(
          input,
          (type, delta, contentIndex) => {
            const owner = active()
            if (!owner || owner.abortSignal.aborted || !accepting) return
            if (type === 'thinking_delta') thinking += delta
            owner.onDelta({
              type,
              delta,
              contentIndex,
              sessionId: owner.sessionId,
              runId: owner.runId,
            })
          },
          tool,
          {
            reasoning: activity,
            result(result) {
              if (!accepting || result.status !== 'completed')
                throw Error('Unexpected intermediate native result')
              project(result, false)
            },
          },
        )
      } finally {
        accepting = false
        await Promise.all(pending)
        activity(false)
      }
    },
    finish(result: NativeResult) {
      return project(result, true)
    },
    async steer(
      run: DriverTurnRequest,
      input: ExternalPrompt,
      item: DriverTurnRequest['inputs'][number],
    ) {
      const id = input.inputIds[0]!
      const claimed = db.transaction(() => {
        if (!accepting || current() !== run) return false
        if (
          !db.run(
            `UPDATE inbox_events SET status='processing',run_id=? WHERE id=? AND session_id=? AND status='pending' AND source IN ('channel','user') AND passive=0`,
            run.runId,
            id,
            run.sessionId,
          ).changes
        )
          return false
        mark(run, input)
        return true
      })
      if (!claimed) return false
      const request = (async () => {
        try {
          const accepted = await peer.steer(input)
          if (!accepted) {
            if (!outstanding.delete(input.id))
              throw Error('Peer rejected an input already covered by a result')
            db.run(
              `UPDATE inbox_events SET status='pending',run_id=NULL,processed_at=NULL,payload_json=json_remove(payload_json,'$.externalSendId') WHERE id=? AND run_id=? AND status IN ('processing','done')`,
              id,
              run.runId,
            )
            return false
          }
          if (current() === run) projectInput(db, { ...run, inputs: [item] })
          return true
        } catch (cause) {
          uncertain = true
          throw new UncertainDeliveryError(
            'External steer delivery is uncertain. Check history before retrying.',
            { cause },
          )
        }
      })()
      pending.add(request)
      try {
        return await request
      } finally {
        pending.delete(request)
      }
    },
  }
}
