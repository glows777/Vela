import { mock } from 'bun:test'
import assert from 'node:assert/strict'
import type { VelaRuntime } from '@glows777/vela'
import type { Event } from '../../src/shared/bridge.ts'

type ScheduledTimer = {
  id: number
  delay: number
  fn: () => void
  cleared: boolean
}

let nextTimerId = 1
const timers = new Map<number, ScheduledTimer>()
const recordedDelays: number[] = []
const realSetTimeout = globalThis.setTimeout
const realClearTimeout = globalThis.clearTimeout

globalThis.setTimeout = ((fn: (...args: unknown[]) => void, delay = 0) => {
  const id = nextTimerId++
  const ms = Number(delay) || 0
  const entry: ScheduledTimer = {
    id,
    delay: ms,
    fn: () => fn(),
    cleared: false,
  }
  timers.set(id, entry)
  recordedDelays.push(ms)
  return {
    id,
    unref() {
      return this
    },
    ref() {
      return this
    },
  } as unknown as ReturnType<typeof setTimeout>
}) as typeof setTimeout

globalThis.clearTimeout = ((handle: unknown) => {
  const id =
    handle && typeof handle === 'object' && 'id' in handle
      ? Number((handle as { id: unknown }).id)
      : Number(handle)
  const entry = timers.get(id)
  if (entry) {
    entry.cleared = true
    timers.delete(id)
  }
}) as typeof clearTimeout

const flushMicrotasks = async () => {
  for (let i = 0; i < 12; i++) await Promise.resolve()
}

const fireNextTimer = async (): Promise<number | undefined> => {
  const first = timers.values().next().value
  if (!first) return undefined
  timers.delete(first.id)
  first.fn()
  await flushMicrotasks()
  return first.delay
}

const resumeListeners = new Set<() => void>()
mock.module('electron', () => ({
  app: {},
  BrowserWindow: {},
  dialog: {},
  powerMonitor: {
    on(event: string, listener: () => void) {
      if (event === 'resume') resumeListeners.add(listener)
    },
    off(event: string, listener: () => void) {
      if (event === 'resume') resumeListeners.delete(listener)
    },
  },
}))

type FakeConn = {
  id: number
  runtime: VelaRuntime
  disconnect: () => void
  disposed: boolean
}
let connSeq = 0
let failConnectsRemaining = 0
let connectAttempts = 0
let stopGate: ReturnType<typeof Promise.withResolvers<void>> | undefined
const connections: FakeConn[] = []
const observedHostPaths: Array<string | undefined> = []

mock.module('@glows777/vela', () => ({
  connectRuntime: async (opts: {
    hostEnv?: NodeJS.ProcessEnv
    onDisconnect?: (err: Error) => void
  }) => {
    observedHostPaths.push(opts.hostEnv?.PATH)
    connectAttempts += 1
    if (failConnectsRemaining > 0) {
      failConnectsRemaining -= 1
      throw new Error('ECONNREFUSED')
    }
    const id = ++connSeq
    const entry: FakeConn = {
      id,
      disposed: false,
      disconnect: () => opts.onDisconnect?.(new Error('socket closed')),
      runtime: {
        agentDir: '/tmp/fake-agent',
        ready: async () => {},
        dispose: async () => {
          entry.disposed = true
        },
        settings: { get: async () => ({ folder: '/tmp/fake-agent' }) },
      } as unknown as VelaRuntime,
    }
    connections.push(entry)
    return entry.runtime
  },
  getDaemonStatus: async () => ({ running: true }),
  stopDaemon: async () => {
    if (stopGate) await stopGate.promise
  },
}))

const { createManagedDaemonClient } = await import(
  '../../src/main/runtime-connection.ts'
)

const published: Event[] = []
let reconnectedCount = 0
const client = await createManagedDaemonClient(
  (event) => published.push(event),
  () => {},
  () => {
    reconnectedCount += 1
  },
)

try {
  assert.equal(resumeListeners.size, 1)
  const rt1 = connections[0]!
  assert.equal(client.runtime(), rt1.runtime)
  assert.equal(client.disconnected, false)

  // 1) Force-reconnect replaces rt1 with rt2; a late onDisconnect from rt1 must be ignored.
  await client.reconnect({ force: true })
  const rt2 = connections[1]!
  assert.equal(client.runtime(), rt2.runtime)
  assert.equal(client.disconnected, false)
  rt1.disconnect()
  await flushMicrotasks()
  assert.equal(client.disconnected, false)
  assert.equal(timers.size, 0)

  // 2) Disconnect rt2 while daemon stays down across the 4-step burst + 6 background retries.
  recordedDelays.length = 0
  connectAttempts = 0
  failConnectsRemaining = 4 + 6 // 4 burst + 6 background failures; 7th background succeeds.
  rt2.disconnect()
  await flushMicrotasks()
  assert.equal(client.disconnected, true)

  const fired: number[] = []
  for (let i = 0; i < 3 + 7; i++) {
    const delay = await fireNextTimer()
    assert.ok(delay !== undefined, `expected timer #${i}`)
    fired.push(delay)
  }
  assert.deepEqual(
    fired,
    [300, 800, 1500, 3000, 6000, 12000, 24000, 30000, 30000, 30000],
  )
  assert.equal(client.disconnected, false)
  assert.equal(timers.size, 0)
  assert.equal(connectAttempts, 11)
  assert.equal(reconnectedCount, 2)
  const rt3 = connections[2]!
  assert.equal(client.runtime(), rt3.runtime)

  // 3) powerMonitor resume cancels backoff and reconnects immediately when disconnected.
  failConnectsRemaining = 4 // exhaust burst
  rt3.disconnect()
  await flushMicrotasks()
  for (let i = 0; i < 3; i++) await fireNextTimer()
  assert.equal(client.disconnected, true)
  assert.equal(timers.size, 1)
  assert.equal(timers.values().next().value?.delay, 3000)

  failConnectsRemaining = 0
  for (const listener of resumeListeners) listener()
  await flushMicrotasks()
  assert.equal(client.disconnected, false)
  assert.equal(timers.size, 0)
  const rt4 = connections[3]!

  // 4) restart() cancels pending background retry and suppresses scheduling while restarting.
  failConnectsRemaining = 4
  rt4.disconnect()
  await flushMicrotasks()
  for (let i = 0; i < 3; i++) await fireNextTimer()
  assert.equal(timers.size, 1)

  stopGate = Promise.withResolvers<void>()
  failConnectsRemaining = 0
  const restartPromise = client.restart()
  await flushMicrotasks()
  assert.equal(timers.size, 0)
  // Calling resume while restarting must not trigger a competing reconnect or timer.
  const attemptsBeforeResume = connectAttempts
  for (const listener of resumeListeners) listener()
  await flushMicrotasks()
  assert.equal(connectAttempts, attemptsBeforeResume)
  assert.equal(timers.size, 0)
  stopGate.resolve()
  stopGate = undefined
  await restartPromise
  assert.equal(client.disconnected, false)
  assert.equal(timers.size, 0)
  const rt5 = connections[4]!

  // 5) dispose() cancels pending background retry and removes powerMonitor listener.
  failConnectsRemaining = 4
  rt5.disconnect()
  await flushMicrotasks()
  for (let i = 0; i < 3; i++) await fireNextTimer()
  assert.equal(timers.size, 1)
  await client.dispose()
  assert.equal(timers.size, 0)
  assert.equal(resumeListeners.size, 0)
  // Stale disconnect after dispose is a no-op.
  rt5.disconnect()
  assert.equal(timers.size, 0)

  console.log(
    JSON.stringify({
      ok: true,
      fired,
      publishedCount: published.length,
      firstHostPath: observedHostPaths[0],
    }),
  )
} finally {
  globalThis.setTimeout = realSetTimeout
  globalThis.clearTimeout = realClearTimeout
}
