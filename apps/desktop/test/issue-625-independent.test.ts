import { expect, test } from 'bun:test'
import type { StreamDeltaEvent } from '@glows777/vela'
import { createSessionStreamDispatcher } from '../src/main/runtime-stream-dispatcher.ts'
import type { Event } from '../src/shared/bridge.ts'

const sessionId = 'local-1'
const runId = 'shared-run'
const frame = (seq: number, delta: string): StreamDeltaEvent => ({
  sessionId,
  runId,
  type: 'text_delta',
  contentIndex: 0,
  seq,
  delta,
})

function dispatcher(publish: (event: Event) => void) {
  return createSessionStreamDispatcher({
    publish,
    isActive: () => true,
    resolveChannel: async () => 'local',
    isLarkAuthorized: async () => true,
  })
}

test('cold attach uses the verified newer buffer when the producer stops', async () => {
  const seen: number[] = []
  const d = dispatcher((event) => {
    if (event.type === 'stream' && event.value.type === 'text_delta') {
      seen.push(event.value.seq!)
    }
  })
  const snapshots = [[frame(4, 'Checking.')], [frame(6, 'Checking.')]]
  let reads = 0
  try {
    await d.hydrateSession(
      sessionId,
      runId,
      async () => snapshots[reads++] ?? snapshots[1]!,
    )
    expect(seen).toEqual([6])
  } finally {
    d.dispose()
  }
})

test('queued commits keep separate boundaries when the same run produces two steps', async () => {
  const d = dispatcher(() => {})
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const held = d.enqueueTask(sessionId, async () => gate)
  const watermarks: (number | undefined)[] = []
  const commit = (id: number) => {
    d.noteCommitIngress(sessionId, runId, id)
    d.reserveDurable(sessionId, id)
    return d.enqueueDurable(sessionId, id, async () => {
      d.noteCommitIngress(sessionId, runId, id)
      watermarks.push(d.commitDeltaSeq(sessionId, runId))
    })
  }
  try {
    d.enqueueDelta(frame(4, 'Step A'))
    const first = commit(10)
    d.enqueueDelta(frame(6, 'Step B'))
    const second = commit(11)
    release()
    await Promise.all([held, first, second])
    expect(watermarks).toEqual([4, 6])
  } finally {
    d.dispose()
  }
})

test('cold attach never discards the second distinct snapshot if no further delta arrives', async () => {
  const seen: string[] = []
  const d = dispatcher((event) => {
    if (event.type === 'stream' && event.value.type === 'text_delta') {
      seen.push(event.value.delta)
    }
  })
  const snapshots = [[frame(4, 'Step A')], [frame(6, 'Step B')]]
  let reads = 0
  try {
    await d.hydrateSession(
      sessionId,
      runId,
      async () => snapshots[reads++] ?? snapshots[1]!,
    )
    expect(seen).toEqual(['Step B'])
  } finally {
    d.dispose()
  }
})
