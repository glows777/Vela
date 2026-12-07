import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRuntime, type StreamDeltaEvent } from '@glows777/vela'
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

test('createSessionStreamDispatcher tracks monotonic StreamDeltaEvent.seq across coalesced deltas, tool_output_delta, and invalidation', async () => {
  const emitted: Event[] = []
  const dispatcher = createSessionStreamDispatcher({
    isActive: () => true,
    resolveChannel: async () => 'local',
    isLarkAuthorized: async () => false,
    publish: (ev) => emitted.push(ev),
  })

  // Coalesced text_delta frames must retain max seq and emit tool_output_delta seq.
  dispatcher.enqueueDelta({
    seq: 1,
    type: 'text_delta',
    sessionId: 's-seq',
    runId: 'r-seq',
    contentIndex: 0,
    delta: 'Hel',
  })
  dispatcher.enqueueDelta({
    seq: 2,
    type: 'text_delta',
    sessionId: 's-seq',
    runId: 'r-seq',
    contentIndex: 0,
    delta: 'lo',
  })
  dispatcher.enqueueDelta({
    seq: 3,
    type: 'tool_output_delta',
    sessionId: 's-seq',
    runId: 'r-seq',
    toolCallId: 'tc-1',
    toolName: 'bash',
    delta: 'ok\n',
  })
  await new Promise((r) => setTimeout(r, 15))

  // Stale / replayed seq <= 3 on the same session must be dropped; seq 4 passes.
  dispatcher.enqueueDelta({
    seq: 2,
    type: 'text_delta',
    sessionId: 's-seq',
    runId: 'r-seq',
    contentIndex: 0,
    delta: 'DUP',
  })
  dispatcher.enqueueDelta({
    seq: 3,
    type: 'text_delta',
    sessionId: 's-seq',
    runId: 'r-seq',
    contentIndex: 0,
    delta: 'DUP2',
  })
  dispatcher.enqueueDelta({
    seq: 4,
    type: 'text_delta',
    sessionId: 's-seq',
    runId: 'r-seq',
    contentIndex: 0,
    delta: '!',
  })
  await new Promise((r) => setTimeout(r, 15))

  const textDeltas = emitted
    .filter(
      (ev): ev is Extract<Event, { type: 'stream' }> =>
        ev.type === 'stream' && ev.value.type === 'text_delta',
    )
    .map((ev) => (ev.value as { delta: string; seq?: number }).delta)
  expect(textDeltas).toEqual(['Hello', '!'])

  const toolOutputs = emitted
    .filter(
      (ev): ev is Extract<Event, { type: 'stream' }> =>
        ev.type === 'stream' && ev.value.type === 'tool_output_delta',
    )
    .map((ev) => (ev.value as { seq?: number; delta: string }).seq)
  expect(toolOutputs).toEqual([3])

  // invalidateSession clears watermark so a new run/session reset with low seq is delivered.
  dispatcher.invalidateSession('s-seq')
  const prevCount = emitted.length
  const resetDelta: StreamDeltaEvent = {
    seq: 1,
    type: 'text_delta',
    sessionId: 's-seq',
    runId: 'r-seq-2',
    contentIndex: 0,
    delta: 'Fresh',
  }
  dispatcher.enqueueDelta(resetDelta)
  await new Promise((r) => setTimeout(r, 15))

  const afterReset = emitted
    .slice(prevCount)
    .filter(
      (ev): ev is Extract<Event, { type: 'stream' }> =>
        ev.type === 'stream' && ev.value.type === 'text_delta',
    )
    .map((ev) => (ev.value as { delta: string }).delta)
  expect(afterReset).toEqual(['Fresh'])

  dispatcher.dispose()
})
