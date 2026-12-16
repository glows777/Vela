import type { VelaDatabase } from '../../db/index.ts'
import type { BlobStore } from '../../runtime/blobs.ts'
import {
  type DriverTurnRequest,
  type DriverTurnResult,
  LostRunOwnershipError,
} from '../../runtime/driver.ts'
import type { ExternalDriverId } from '../../shared/external-drivers.ts'
import { Refusal } from './codex/wire.ts'
import { authenticationError } from './driver-helpers.ts'
import { nativeBinding, saveBinding } from './native-session.ts'
import {
  type ExternalReplyBlock,
  projectInput,
  projectResult,
} from './projection.ts'
import { retainReturnedImage } from './returned-images.ts'
import type {
  ExternalPeer,
  ExternalPrompt,
  NativeResult,
  NativeToolUpdate,
} from './transport.ts'

export class UncertainDeliveryError extends Error {}

function isPreTurnRefusal(
  driver: ExternalDriverId,
  error: unknown,
): error is Refusal {
  return (
    driver === 'codex' &&
    error instanceof Refusal &&
    error.method === 'turn/start'
  )
}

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
  driver: ExternalDriverId,
  peer: ExternalPeer,
  native: boolean,
  active: () => DriverTurnRequest | undefined,
  blobs: BlobStore,
) {
  const outstanding = new Map<string, ExternalPrompt>()
  const seen = new Set<string>()
  const unprojected = new Map<string, DriverTurnRequest['inputs'][number]>()
  function confirm(run: DriverTurnRequest, id: string) {
    const item = unprojected.get(id)
    if (!item) return
    projectInput(db, { ...run, inputs: [item] })
    unprojected.delete(id)
  }
  const pending = new Set<Promise<boolean>>()
  let imageWrites = Promise.resolve()
  const tools = new Map<string, NativeToolUpdate>()
  const toolStartedAt = new Map<string, number>()
  let blocks: ExternalReplyBlock[] = []
  let turnStartedAt: number | undefined
  let thinking = ''
  let reasoning = false
  let accepting = false
  let uncertain = false
  let refusal: Refusal | undefined
  function appendBlock(
    type: 'text' | 'thinking',
    text: string,
    index: number,
    commentary?: boolean,
  ) {
    const existing = blocks.findIndex(
      (b) =>
        b.type === type &&
        b.index === index &&
        Boolean(b.commentary) === Boolean(commentary),
    )
    if (existing >= 0) {
      const prev = blocks[existing]!
      if (prev.type !== 'tool') {
        blocks[existing] = { ...prev, text: prev.text + text }
      }
      return
    }
    blocks.push({
      type,
      text,
      index,
      ...(commentary ? { commentary: true } : {}),
    })
  }
  function current() {
    const run = active()
    if (!run || !ownsTurn(db, run, peer.id)) return
    return run
  }
  function activity(value: boolean) {
    const run = active()
    if (!run || reasoning === value || (value && run.abortSignal.aborted))
      return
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
    let previousHistory: ReturnType<typeof nativeBinding>['history'] | undefined
    if (native) {
      const binding = nativeBinding(db, run.sessionId, peer.id)
      previousHistory = binding.history
      saveBinding(db, run.sessionId, { ...binding, history: 'uncertain' })
    }
    outstanding.set(input.id, input)
    return previousHistory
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
      for (const id of inputIds) {
        confirm(run, id)
        outstanding.delete(id)
      }
      seen.add(resultId)
    }
    const missing = native && final && completed && outstanding.size > 0
    const now = Date.now()
    const durationMs =
      turnStartedAt !== undefined ? Math.max(0, now - turnStartedAt) : undefined
    const outcome = projectResult(
      db,
      run,
      result,
      driver,
      peer.id,
      thinking,
      [...tools.values()],
      native ? { final: final && !missing, beforeId } : undefined,
      blocks.length || durationMs !== undefined
        ? { blocks, durationMs }
        : undefined,
    )
    tools.clear()
    toolStartedAt.clear()
    blocks = []
    turnStartedAt = final ? undefined : now
    thinking = ''
    if (missing)
      return {
        status: 'interrupted',
        error:
          'Native turn ended before all accepted inputs were answered. Check session history before retrying.',
      }
    return outcome
  }
  function tool({
    contentIndex,
    outputPreview,
    returnedImages,
    ...update
  }: NativeToolUpdate) {
    const run = current()
    if (!run || !accepting) return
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
    const terminal = update.status === 'completed' || update.status === 'failed'
    if (!previous) {
      if (!terminal) toolStartedAt.set(update.id, Date.now())
      blocks.push({ type: 'tool', id: item.id })
      if (contentIndex !== undefined) {
        run.onDelta({
          type: 'toolcall_end',
          sessionId: run.sessionId,
          runId: run.runId,
          contentIndex,
          toolCall: {
            toolCallId: item.id,
            toolName: item.name,
            input: item.input ?? {},
          },
        })
      }
      run.onEvent({
        type: 'tool_started',
        runId: run.runId,
        toolCallId: item.id,
        toolName: item.name,
        input: item.input ?? {},
      })
    }
    if (outputPreview !== undefined) {
      // Desktop already treats tool content parts as replacement snapshots.
      run.onDelta({
        type: 'tool_output_delta',
        sessionId: run.sessionId,
        runId: run.runId,
        toolCallId: item.id,
        toolName: item.name,
        delta: JSON.stringify({
          content: [{ type: 'text', text: outputPreview }],
        }),
      })
    }
    if (!terminal) return
    const startedAt = toolStartedAt.get(update.id)
    toolStartedAt.delete(update.id)
    const durationMs =
      startedAt !== undefined ? Math.max(0, Date.now() - startedAt) : undefined
    const finish = () =>
      run.onEvent({
        type: 'tool_finished',
        runId: run.runId,
        toolCallId: item.id,
        toolName: item.name,
        isError: update.status === 'failed',
        ...(durationMs !== undefined ? { durationMs } : {}),
        result: item.output,
        details: item.content,
      })
    if (!returnedImages?.length) {
      finish()
      return
    }
    imageWrites = imageWrites.then(async () => {
      const images = await Promise.all(
        returnedImages.map((image) => retainReturnedImage(blobs, run, image)),
      )
      if (current() !== run) {
        await Promise.all(
          images.map((image) =>
            'blobId' in image && image.blobId
              ? blobs.deleteBlob(image.blobId)
              : undefined,
          ),
        )
        return
      }
      item.output = images
      finish()
    })
    // The prompt joins the ordered writes before projecting its terminal receipt.
    void imageWrites.catch(() => {})
  }
  return {
    pause() {
      activity(false)
    },
    get accepting() {
      return accepting
    },
    get uncertain() {
      return uncertain
    },
    get refusal() {
      return refusal
    },
    async prompt(input: ExternalPrompt) {
      const run = current()
      if (!run) throw Error('External prompt is no longer active')
      const previousHistory = db.transaction(() => {
        projectInput(db, run)
        return mark(run, input)
      })
      accepting = true
      turnStartedAt ??= Date.now()
      try {
        return await peer.prompt(
          input,
          (type, delta, contentIndex, commentary) => {
            // Streaming checks the in-memory turn and lifetime. The send and
            // result transactions verify durable ownership separately.
            const owner = active()
            if (!owner || owner.abortSignal.aborted || !accepting) return
            if (type === 'thinking_delta') thinking += delta
            appendBlock(
              type === 'thinking_delta' ? 'thinking' : 'text',
              delta,
              contentIndex,
              commentary,
            )
            owner.onDelta({
              type:
                type === 'text_delta' && commentary ? 'commentary_delta' : type,
              delta,
              contentIndex,
              sessionId: owner.sessionId,
              runId: owner.runId,
            })
          },
          tool,
          {
            reasoning(value) {
              if (accepting) activity(value)
            },
            result(result) {
              if (!accepting || result.status !== 'completed')
                throw Error('Unexpected intermediate native result')
              project(result, false)
            },
          },
        )
      } catch (cause) {
        if (isPreTurnRefusal(driver, cause)) {
          refusal = cause
          outstanding.delete(input.id)
        }
        if (
          !native ||
          refusal ||
          run.abortSignal.aborted ||
          authenticationError(driver, cause) ||
          cause instanceof LostRunOwnershipError
        )
          throw cause
        throw new UncertainDeliveryError(
          'Native input delivery could not be confirmed. Check session history before retrying.',
          { cause },
        )
      } finally {
        accepting = false
        await Promise.all([...pending, imageWrites])
        if (
          refusal &&
          native &&
          previousHistory &&
          previousHistory !== 'uncertain' &&
          !uncertain &&
          !seen.size &&
          !outstanding.size &&
          db.open
        ) {
          db.transaction(() => {
            if (!ownsTurn(db, run, peer.id)) return
            const binding = nativeBinding(db, run.sessionId, peer.id)
            if (binding.history === 'uncertain')
              saveBinding(db, run.sessionId, {
                ...binding,
                history: previousHistory,
              })
          })
        }
        activity(false)
      }
    },
    finish(result: NativeResult) {
      const run = active()
      if (run?.abortSignal.aborted) {
        const stopped = { ...result, status: 'stopped' as const }
        if (result.report && native)
          projectResult(db, run, stopped, driver, peer.id, '', [], {
            final: false,
          })
        return { status: 'stopped' as const }
      }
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
      unprojected.set(input.id, item)
      function commitInput() {
        const owner = current()
        if (owner?.runId === run.runId) confirm(owner, input.id)
        else if (
          db.open &&
          db.get(
            "SELECT 1 FROM runs WHERE id=? AND owner_token=? AND status='waiting_human'",
            run.runId,
            run.ownerToken,
          )
        )
          confirm(run, input.id)
      }
      const request = (async () => {
        try {
          const accepted = await peer.steer(input)
          if (!accepted) {
            if (!outstanding.delete(input.id))
              throw Error('Peer rejected an input already covered by a result')
            unprojected.delete(input.id)
            db.run(
              `UPDATE inbox_events SET status='pending',run_id=NULL,processed_at=NULL,payload_json=json_remove(payload_json,'$.externalSendId') WHERE id=? AND run_id=? AND status IN ('processing','done')`,
              id,
              run.runId,
            )
            return false
          }
          commitInput()
          return true
        } catch (cause) {
          uncertain = true
          commitInput()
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
