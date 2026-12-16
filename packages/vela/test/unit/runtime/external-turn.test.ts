import { afterEach, expect, spyOn, test } from 'bun:test'
import { openDatabase, type VelaDatabase } from '../../../src/db/index.ts'
import { externalTurn } from '../../../src/driver/external/external-turn.ts'
import { saveBinding } from '../../../src/driver/external/native-session.ts'
import type { ExternalPeer } from '../../../src/driver/external/transport.ts'
import type { BlobStore } from '../../../src/runtime/blobs.ts'
import type { DriverTurnRequest } from '../../../src/runtime/driver.ts'
import type { RuntimeEventPayload } from '../../../src/runtime/events.ts'

const TINY_PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

const cleanups: (() => void)[] = []

afterEach(() => {
  while (cleanups.length) cleanups.pop()?.()
})

function setupTurn(options: {
  prompt: ExternalPeer['prompt']
  storeOutboundBytes?: BlobStore['storeOutboundBytes']
}): {
  db: VelaDatabase
  events: RuntimeEventPayload[]
  turn: ReturnType<typeof externalTurn>
} {
  const db = openDatabase({ path: ':memory:' })
  cleanups.push(() => db.close())
  const nowIso = '2026-12-16T00:00:00.000Z'
  const sessionId = 's-ext'
  const runId = 'r-ext'
  const ownerToken = 'tok-ext'
  const nativeId = 'native-ext-1'
  db.run(
    "INSERT INTO sessions (id, kind, driver, external_session_id, state, created_at, updated_at) VALUES (?, 'chat', 'codex', ?, 'running', ?, ?)",
    sessionId,
    nativeId,
    nowIso,
    nowIso,
  )
  db.run(
    "INSERT INTO runs (id, session_id, driver, trigger, status, owner_token, started_at, updated_at) VALUES (?, ?, 'codex', 'user', 'running', ?, ?, ?)",
    runId,
    sessionId,
    ownerToken,
    nowIso,
    nowIso,
  )
  db.run(
    "INSERT INTO inbox_events (id, session_id, source, status, payload_json, run_id, created_at) VALUES ('in-1', ?, 'user', 'processing', '{\"text\":\"hi\"}', ?, ?)",
    sessionId,
    runId,
    nowIso,
  )
  saveBinding(db, sessionId, { nativeId, history: 'confirmed', fork: false })

  const events: RuntimeEventPayload[] = []
  const run: DriverTurnRequest = {
    sessionId,
    projectId: null,
    runId,
    ownerToken,
    trigger: 'user',
    inputs: [
      {
        id: 'in-1',
        source: 'user',
        wake: true,
        passive: false,
        payload: { text: 'hi' },
        createdAt: nowIso,
      },
    ],
    recoverPending: false,
    allowWaitingHuman: false,
    abortSignal: new AbortController().signal,
    onDelta: () => {},
    onEvent: (payload) => events.push(payload),
  }
  const peer: ExternalPeer = {
    id: nativeId,
    prompt: options.prompt,
    steer: async () => false,
    cancel: async () => {},
    set: async () => {},
  }
  const blobs = {
    storeOutboundBytes:
      options.storeOutboundBytes ??
      (async () => ({ id: 'blob-default' }) as never),
    deleteBlob: async () => {},
  } as unknown as BlobStore
  const turn = externalTurn(db, 'codex', peer, true, () => run, blobs)
  return { db, events, turn }
}

test('externalTurn records tool_finished durationMs, excludes imageWrites, clears on finish/project, and omits first-seen terminal calls', async () => {
  let clock = 1_000
  const nowSpy = spyOn(Date, 'now').mockImplementation(() => clock)
  cleanups.push(() => nowSpy.mockRestore())

  let storedImages = 0
  const { events, turn } = setupTurn({
    storeOutboundBytes: async () => {
      storedImages += 1
      await Promise.resolve()
      clock += 4_600
      return { id: `blob-${storedImages}` } as never
    },
    prompt: async (_input, _delta, tool, nativeEvents) => {
      // Standard in-flight -> progress -> completed tracks from first observation.
      tool?.({
        id: 'cmd-ok',
        name: 'commandExecution',
        status: 'in_progress',
        input: 'sleep 8',
      })
      clock = 3_000
      tool?.({
        id: 'cmd-ok',
        name: 'commandExecution',
        status: 'in_progress',
        outputPreview: 'working...',
      })
      clock = 9_500
      tool?.({
        id: 'cmd-ok',
        name: 'commandExecution',
        status: 'completed',
        output: 'ok',
      })

      // Duplicate terminal update after completion omits durationMs because entry was cleared on finish.
      clock = 15_000
      tool?.({
        id: 'cmd-ok',
        name: 'commandExecution',
        status: 'completed',
        output: 'ok',
      })

      // Claude-style initial update with omitted status -> failed records durationMs.
      clock = 10_000
      tool?.({ id: 'cmd-fail', name: 'bash', input: { command: 'false' } })
      clock = 11_250
      tool?.({
        id: 'cmd-fail',
        name: 'bash',
        status: 'failed',
        output: 'boom',
      })

      // Backward wall-clock jump clamps to 0.
      clock = 12_500
      tool?.({ id: 'cmd-skew', name: 'bash', status: 'in_progress' })
      clock = 12_000
      tool?.({ id: 'cmd-skew', name: 'bash', status: 'completed' })

      // Image persistence time (imageWrites) is excluded from tool_finished durationMs.
      clock = 20_000
      tool?.({ id: 'img-1', name: 'imageGeneration', status: 'in_progress' })
      clock = 20_400
      tool?.({
        id: 'img-1',
        name: 'imageGeneration',
        status: 'completed',
        returnedImages: [{ data: TINY_PNG }],
      })

      // First-seen already completed or failed omits durationMs instead of emitting 0.
      clock = 21_000
      tool?.({ id: 'seen-done', name: 'webSearch', status: 'completed' })
      tool?.({ id: 'seen-fail', name: 'webSearch', status: 'failed' })

      // Intermediate project() clears tracked start times so a reused ID later is not timed from the prior step.
      clock = 22_000
      tool?.({ id: 'carry', name: 'commandExecution', status: 'in_progress' })
      nativeEvents?.result({
        status: 'completed',
        resultId: 'res-1',
        inputIds: ['send-1'],
        replyText: 'intermediate',
      })
      clock = 30_000
      tool?.({ id: 'carry', name: 'commandExecution', status: 'completed' })

      return { status: 'completed', replyText: 'done' }
    },
  })

  await turn.prompt({
    id: 'send-1',
    text: 'hi',
    images: [],
    inputIds: ['in-1'],
  })

  expect(storedImages).toBe(1)
  const finished = events.filter(
    (event): event is Extract<RuntimeEventPayload, { type: 'tool_finished' }> =>
      event.type === 'tool_finished',
  )
  const byId = (id: string) =>
    finished.filter((event) => event.toolCallId === id)

  expect(byId('cmd-ok')).toHaveLength(2)
  expect(byId('cmd-ok')[0]?.durationMs).toBe(8_500)
  expect('durationMs' in byId('cmd-ok')[1]!).toBe(false)

  expect(byId('cmd-fail')[0]).toMatchObject({
    isError: true,
    durationMs: 1_250,
  })
  expect(byId('cmd-skew')[0]?.durationMs).toBe(0)
  expect(byId('img-1')[0]?.durationMs).toBe(400)
  expect('durationMs' in byId('seen-done')[0]!).toBe(false)
  expect('durationMs' in byId('seen-fail')[0]!).toBe(false)
  expect('durationMs' in byId('carry')[0]!).toBe(false)
})
