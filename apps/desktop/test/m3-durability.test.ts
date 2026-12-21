import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRuntime, type LiveTurnPatchEvent } from '@glows777/vela'
import { createFauxModel } from '@glows777/vela/testing'
import {
  createDesktopSession,
  DesktopClientIdTracker,
  fetchDesktopMessages,
  submitDesktopMessage,
} from '../src/main/runtime-bridge.ts'
import { createSessionStreamDispatcher } from '../src/main/runtime-stream-dispatcher.ts'
import { reconcileLocalMessages } from '../src/renderer/store-state.ts'
import type { Event } from '../src/shared/bridge.ts'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn()
  }
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('submitDesktopMessage persists clientMessageId on runtime messages and survives fresh tracker restart', async () => {
  const agentDir = tempDir('vela-m3-cid-agent-')
  const workspace = tempDir('vela-m3-cid-ws-')
  const rt = createRuntime({
    agentDir,
    defaultModel: createFauxModel({
      responses: ['Persisted correlation ACK.'],
    }),
    mcp: false,
    trustOverride: () => true,
  })
  cleanups.push(() => rt.dispose())
  await rt.ready()

  const project = await rt.projects.create({
    name: 'DurableCidProj',
    cwd: workspace,
    hubSessionId: false,
  })
  const session = await createDesktopSession(rt, {
    projectId: project.id,
    name: 'Durable CID check',
  })

  const liveTracker = new DesktopClientIdTracker()
  const receipt = await submitDesktopMessage(rt, false, liveTracker, {
    method: 'submit',
    channel: 'local',
    message: {
      projectId: project.id,
      sessionId: session.sessionId,
      text: 'Persist my token',
      clientMessageId: 'cid-durable-1',
    },
  })
  expect(receipt.outcome).toBe('posted')

  await rt.waitForIdle(session.sessionId)

  // Read back through a fresh tracker (zero in-memory state) to prove persistence in SQLite.
  const coldTracker = new DesktopClientIdTracker()
  const history = await fetchDesktopMessages(
    rt,
    { sessionId: session.sessionId, limit: 20 },
    coldTracker,
  )
  const userMessage = history.messages.find(
    (msg) => msg.role === 'user' && msg.text === 'Persist my token',
  )
  expect(userMessage?.clientMessageId).toBe('cid-durable-1')
  expect(userMessage?.clientMessageIds).toEqual(['cid-durable-1'])

  // Ensure batched reconciliation clears optimistic rows without guessing text.
  const reconciled = reconcileLocalMessages(
    [
      {
        id: 'pending:cid-durable-1',
        sessionId: session.sessionId,
        role: 'user',
        text: 'Persist my token (stale local)',
        createdAt: '2026-12-07T10:00:00.000Z',
        clientMessageId: 'cid-durable-1',
      },
    ],
    history.messages,
  )
  expect(
    reconciled.filter((m) => m.id === 'pending:cid-durable-1'),
  ).toHaveLength(0)
  expect(reconciled.some((m) => m.clientMessageId === 'cid-durable-1')).toBe(
    true,
  )
})

test('createSessionStreamDispatcher enforces monotonic LiveTurnPatchEvent revisions, resyncs on gaps, and resets on session delete', async () => {
  const emitted: Event[] = []
  const dispatcher = createSessionStreamDispatcher({
    isActive: () => true,
    resolveChannel: async () => 'local',
    isLarkAuthorized: async () => false,
    publish: (ev) => emitted.push(ev),
  })
  const noResync = async () => undefined

  dispatcher.applyLiveStatePatch(
    {
      type: 'live_turn_patch',
      sessionId: 's-seq',
      baseRevision: 0,
      revision: 1,
      durableThroughSeq: 1,
      patch: {
        kind: 'deltas',
        runId: 'r-seq',
        ops: [
          { kind: 'text_delta', contentIndex: 0, delta: 'Hello' },
          {
            kind: 'tool_output_delta',
            toolCallId: 'tc-1',
            toolName: 'bash',
            delta: 'ok\n',
          },
        ],
      },
    },
    noResync,
  )
  await dispatcher.settle('s-seq')

  // Stale / duplicate revisions <= 1 on the same session must be dropped; revision 2 passes.
  dispatcher.applyLiveStatePatch(
    {
      type: 'live_turn_patch',
      sessionId: 's-seq',
      baseRevision: 0,
      revision: 1,
      durableThroughSeq: 1,
      patch: {
        kind: 'deltas',
        runId: 'r-seq',
        ops: [{ kind: 'text_delta', contentIndex: 0, delta: 'DUP' }],
      },
    },
    noResync,
  )
  dispatcher.applyLiveStatePatch(
    {
      type: 'live_turn_patch',
      sessionId: 's-seq',
      baseRevision: 1,
      revision: 2,
      durableThroughSeq: 1,
      patch: {
        kind: 'deltas',
        runId: 'r-seq',
        ops: [{ kind: 'text_delta', contentIndex: 0, delta: '!' }],
      },
    },
    noResync,
  )
  await dispatcher.settle('s-seq')

  const patches = emitted
    .filter(
      (ev): ev is Extract<Event, { type: 'stream' }> =>
        ev.type === 'stream' && ev.value.type === 'live_turn_patch',
    )
    .map((ev) => ev.value)
  expect(patches).toHaveLength(2)
  expect(patches[0]?.revision).toBe(1)
  expect(patches[1]?.revision).toBe(2)

  // Gap (baseRevision > known) triggers getLiveState resync snapshot.
  dispatcher.applyLiveStatePatch(
    {
      type: 'live_turn_patch',
      sessionId: 's-seq',
      baseRevision: 3,
      revision: 4,
      durableThroughSeq: 2,
      patch: { kind: 'run_finished', runId: 'r-seq', status: 'completed' },
    },
    async () => ({
      durableThroughSeq: 2,
      revision: 4,
      liveTurn: null,
    }),
  )
  await dispatcher.settle('s-seq')
  expect(
    emitted.some(
      (ev) =>
        ev.type === 'stream' &&
        ev.value.type === 'live_turn_snapshot' &&
        ev.value.revision === 4,
    ),
  ).toBe(true)

  // Deleting a session clears its revision so a reused session ID can start at revision 1.
  dispatcher.invalidateSession('s-seq', 'deleted')
  const prevCount = emitted.length
  const resetPatch: LiveTurnPatchEvent = {
    type: 'live_turn_patch',
    sessionId: 's-seq',
    baseRevision: 0,
    revision: 1,
    durableThroughSeq: 0,
    patch: {
      kind: 'deltas',
      runId: 'r-seq-2',
      ops: [{ kind: 'text_delta', contentIndex: 0, delta: 'Fresh' }],
    },
  }
  dispatcher.applyLiveStatePatch(resetPatch, noResync)
  await dispatcher.settle('s-seq')

  const afterReset = emitted
    .slice(prevCount)
    .filter(
      (ev): ev is Extract<Event, { type: 'stream' }> =>
        ev.type === 'stream' && ev.value.type === 'live_turn_patch',
    )
  expect(afterReset).toHaveLength(1)

  dispatcher.dispose()
})
