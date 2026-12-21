import { afterEach, describe, expect, test } from 'bun:test'
import {
  FRAME_AUTOMATIC_INPUT,
  FRAME_CLOSE,
} from '../src/main/herdr/framing.ts'
import {
  dispatchHerdrRequest,
  HerdrAttachRegistry,
  type HerdrIpcSender,
} from '../src/main/herdr/ipc-dispatch.ts'
import { SeenTracker } from '../src/main/herdr/labels.ts'
import { CLAUDE_STEER_CSI } from '../src/main/herdr/queue-dispatch.ts'
import {
  type HerdrQueueClient,
  HerdrQueueService,
} from '../src/main/herdr/queue-service.ts'
import {
  createHerdrRuntime,
  type HerdrRuntime,
} from '../src/main/herdr/runtime.ts'
import {
  HERDR_MAX_PUT_BYTES,
  type HerdrAttachHandle,
  type HerdrAttachOptions,
  type HerdrSendOptions,
  type HerdrSnapshot,
  type HerdrTerminal,
  type HerdrTerminalQueueState,
} from '../src/shared/herdr.ts'
import {
  FakeHerdrCore,
  makeTerminalRecord,
  waitFor,
} from './herdr-fake-core.ts'

const activeCores: FakeHerdrCore[] = []
const activeRuntimes: HerdrRuntime[] = []
const activeServices: HerdrQueueService[] = []

afterEach(async () => {
  while (activeServices.length > 0) activeServices.pop()?.dispose()
  while (activeRuntimes.length > 0) activeRuntimes.pop()?.dispose()
  while (activeCores.length > 0) await activeCores.pop()?.close()
})

function makeTerminal(overrides: Partial<HerdrTerminal> = {}): HerdrTerminal {
  return {
    address: 't1',
    machine: null,
    engine: 'agy',
    name: null,
    title: 'Agy',
    labels: {},
    argv: ['agy'],
    cwd: '/workspace/app',
    state: 'live',
    created_ms: 1,
    finished_ms: null,
    pid: 100,
    parent: null,
    cols: 120,
    rows: 36,
    keep: false,
    reason: null,
    exit_code: null,
    signal: null,
    turn: 1,
    reported: true,
    status: { state: 'working', app: 'agy' },
    status_ms: 1000,
    records: {},
    foreground: {
      pid: 500,
      name: 'agy',
      argv: ['agy'],
      cwd: '/workspace/app',
    },
    first_message: null,
    template: null,
    identity: 'id-t1',
    ...overrides,
  }
}

type FakeClientHarness = {
  client: HerdrQueueClient
  getSnapshot(): HerdrSnapshot
  setTerminal(terminal: HerdrTerminal): void
  removeTerminal(address: string): void
  setConnection(connection: HerdrSnapshot['connection']): void
  setNextGetTerminal(terminal: HerdrTerminal | null): void
  setNextSendResultStatus(status: string | null): void
  setFailNextPut(error: Error | null): void
  setFailNextSend(error: Error | null): void
  setFailNextKeys(error: Error | null): void
  setFailNextAttach(error: Error | null): void
  setDeferNextGet(defer: boolean): void
  resolvePendingGet(): void
  setDeferNextPut(defer: boolean): void
  resolvePendingPut(): void
  setDeferNextSend(defer: boolean): void
  resolvePendingSend(): void
  setAttachAutomaticInput(enabled: boolean): void
  setAttachTerminalOverride(terminal: HerdrTerminal | null): void
  onSendHook?: (terminal: string, text: string) => void
  readonly getCalls: string[]
  readonly putCalls: Array<{
    terminal: string
    name: string
    dataBase64: string
  }>
  readonly sendCalls: Array<{
    terminal: string
    text: string
    opts?: HerdrSendOptions
  }>
  readonly keyCalls: Array<{ terminal: string; keys: string[] }>
  readonly attachCalls: HerdrAttachOptions[]
  readonly attachWrites: Array<{
    data: string | Uint8Array
    automatic?: boolean
  }>
  getAttachClosedCount(): number
  readonly queueSnapshots: Array<Record<string, HerdrTerminalQueueState>>
}

function makeFakeQueueClient(
  initialTerminals: HerdrTerminal[] = [makeTerminal()],
): FakeClientHarness {
  const terminals = new Map<string, HerdrTerminal>()
  for (const t of initialTerminals) terminals.set(t.address, t)

  let connection: HerdrSnapshot['connection'] = 'connected'
  let queues: Record<string, HerdrTerminalQueueState> = {}
  let nextGetOverride: HerdrTerminal | null = null
  let nextSendResultStatus: string | null | undefined
  let failNextPut: Error | null = null
  let failNextSend: Error | null = null
  let failNextKeys: Error | null = null
  let failNextAttach: Error | null = null
  let deferNextGet = false
  let pendingGetResolve: (() => void) | null = null
  let deferNextPut = false
  let pendingPutResolve: (() => void) | null = null
  let deferNextSend = false
  let pendingSendResolve: (() => void) | null = null
  let attachAutomaticInput = true
  let attachTerminalOverride: HerdrTerminal | null = null
  let attachClosedCount = 0

  const getCalls: string[] = []
  const putCalls: FakeClientHarness['putCalls'] = []
  const sendCalls: FakeClientHarness['sendCalls'] = []
  const keyCalls: FakeClientHarness['keyCalls'] = []
  const attachCalls: HerdrAttachOptions[] = []
  const attachWrites: FakeClientHarness['attachWrites'] = []
  const queueSnapshots: Array<Record<string, HerdrTerminalQueueState>> = []

  const buildSnapshot = (): HerdrSnapshot => ({
    connection,
    socketPath: '/tmp/fake.sock',
    version: '0.1.23',
    coreName: 'local',
    features: attachAutomaticInput ? ['automatic_input'] : [],
    terminals: [...terminals.values()],
    machines: [],
    docs: {},
    templates: [],
    herdrAppAvailable: false,
    sessionTitles: {},
    ...(Object.keys(queues).length > 0 ? { queues: { ...queues } } : {}),
  })

  const harness: FakeClientHarness = {
    client: {
      getSnapshot: () => buildSnapshot(),
      async get(address) {
        getCalls.push(address)
        if (deferNextGet) {
          deferNextGet = false
          await new Promise<void>((resolve) => {
            pendingGetResolve = resolve
          })
        }
        if (nextGetOverride) {
          const t = nextGetOverride
          nextGetOverride = null
          return t
        }
        const found = terminals.get(address)
        if (!found) throw new Error(`no terminal ${address}`)
        return found
      },
      async put(terminal, name, dataBase64) {
        putCalls.push({ terminal, name, dataBase64 })
        if (deferNextPut) {
          deferNextPut = false
          await new Promise<void>((resolve) => {
            pendingPutResolve = resolve
          })
        }
        if (failNextPut) {
          const err = failNextPut
          failNextPut = null
          throw err
        }
        return {
          path: `/tmp/uploads/${name}`,
          bytes: Buffer.from(dataBase64, 'base64').byteLength,
        }
      },
      async send(terminal, text, opts) {
        sendCalls.push({ terminal, text, opts })
        if (deferNextSend) {
          deferNextSend = false
          await new Promise<void>((resolve) => {
            pendingSendResolve = resolve
          })
        }
        if (failNextSend) {
          const err = failNextSend
          failNextSend = null
          throw err
        }
        const turnBefore = terminals.get(terminal)?.turn ?? 0
        harness.onSendHook?.(terminal, text)
        const status =
          nextSendResultStatus !== undefined ? nextSendResultStatus : 'working'
        nextSendResultStatus = undefined
        // Match real `herdr-core`: `SendResult.turn` is `before.turn` (not `before.turn + 1`).
        return {
          turn: turnBefore,
          started: true,
          status,
        }
      },
      async keys(terminal, keys) {
        keyCalls.push({ terminal, keys })
        if (failNextKeys) {
          const err = failNextKeys
          failNextKeys = null
          throw err
        }
        return { turn: terminals.get(terminal)?.turn ?? 1, status: 'working' }
      },
      async attach(opts) {
        attachCalls.push(opts)
        if (failNextAttach) {
          const err = failNextAttach
          failNextAttach = null
          throw err
        }
        const live = attachTerminalOverride ?? terminals.get(opts.terminal)!
        const handle: HerdrAttachHandle = {
          terminal: live,
          automaticInput: attachAutomaticInput,
          resizeNotifications: false,
          write(data, automatic) {
            attachWrites.push({ data, automatic })
          },
          resize() {},
          focus() {},
          ack() {},
          async close() {
            attachClosedCount++
          },
        }
        return handle
      },
      setQueues(next) {
        queues = { ...next }
        queueSnapshots.push(structuredClone(queues))
      },
    },
    getSnapshot: buildSnapshot,
    setTerminal(terminal) {
      terminals.set(terminal.address, terminal)
    },
    removeTerminal(address) {
      terminals.delete(address)
    },
    setConnection(next) {
      connection = next
    },
    setNextGetTerminal(terminal) {
      nextGetOverride = terminal
    },
    setNextSendResultStatus(status) {
      nextSendResultStatus = status
    },
    setFailNextPut(error) {
      failNextPut = error
    },
    setFailNextSend(error) {
      failNextSend = error
    },
    setFailNextKeys(error) {
      failNextKeys = error
    },
    setFailNextAttach(error) {
      failNextAttach = error
    },
    setDeferNextGet(defer) {
      deferNextGet = defer
    },
    resolvePendingGet() {
      const fn = pendingGetResolve
      pendingGetResolve = null
      fn?.()
    },
    setDeferNextPut(defer) {
      deferNextPut = defer
    },
    resolvePendingPut() {
      const fn = pendingPutResolve
      pendingPutResolve = null
      fn?.()
    },
    setDeferNextSend(defer) {
      deferNextSend = defer
    },
    resolvePendingSend() {
      const fn = pendingSendResolve
      pendingSendResolve = null
      fn?.()
    },
    setAttachAutomaticInput(enabled) {
      attachAutomaticInput = enabled
    },
    setAttachTerminalOverride(terminal) {
      attachTerminalOverride = terminal
    },
    getCalls,
    putCalls,
    sendCalls,
    keyCalls,
    attachCalls,
    attachWrites,
    getAttachClosedCount: () => attachClosedCount,
    queueSnapshots,
  }
  return harness
}

function makeSender(id = 1): HerdrIpcSender {
  return {
    id,
    isDestroyed: () => false,
    sendEvent: () => {},
  }
}

describe('HerdrQueueService', () => {
  test('enqueue holds FIFO order without writing to PTY, enforces bounds, and strips base64/contextPrefix from snapshots', () => {
    const fake = makeFakeQueueClient([makeTerminal()])
    let clock = 1000
    const service = new HerdrQueueService({
      client: fake.client,
      now: () => ++clock,
      maxItemsPerTerminal: 2,
    })
    activeServices.push(service)

    const imgBase64 = Buffer.from('fake-png-bytes').toString('base64')
    const first = service.enqueueMessage({
      terminal: 't1',
      text: 'Follow up 1',
      contextPrefix: '<open-artifacts>Slide 3</open-artifacts>',
      attachments: [
        {
          name: 'shot.png',
          mimeType: 'image/png',
          isImage: true,
          size: 14,
          dataBase64: imgBase64,
        },
      ],
    })
    const second = service.enqueueMessage({
      terminal: 't1',
      text: '',
      attachments: [
        {
          name: 'notes.txt',
          mimeType: 'text/plain',
          isImage: false,
          size: 5,
          dataBase64: Buffer.from('hello').toString('base64'),
        },
      ],
    })

    // Zero bytes written to PTY while working.
    expect(fake.sendCalls).toEqual([])
    expect(fake.putCalls).toEqual([])
    expect(first.id).not.toBe(second.id)

    const snapQueue = fake.getSnapshot().queues?.t1
    expect(snapQueue).toEqual({
      paused: false,
      items: [
        {
          id: first.id,
          text: 'Follow up 1',
          createdAt: 1001,
          attachments: [{ name: 'shot.png', isImage: true, size: 14 }],
        },
        {
          id: second.id,
          text: '',
          createdAt: 1002,
          attachments: [{ name: 'notes.txt', isImage: false, size: 5 }],
        },
      ],
    })
    // Snapshot must never leak raw base64 or internal contextPrefix.
    const serialized = JSON.stringify(snapQueue)
    expect(serialized).not.toContain(imgBase64)
    expect(serialized).not.toContain('open-artifacts')
    expect(serialized).not.toContain('image/png')

    // Enforces queue bound cleanly.
    expect(() =>
      service.enqueueMessage({ terminal: 't1', text: 'Overflow 3' }),
    ).toThrow(/Queue is full/)

    // Enforces empty message rejection.
    expect(() =>
      service.enqueueMessage({ terminal: 't1', text: '   ' }),
    ).toThrow(/requires text/)

    // takeQueuedMessage atomically removes and restores clean text + full base64/mimeType.
    const taken = service.takeQueuedMessage({ terminal: 't1', id: first.id })
    expect(taken).toEqual({
      id: first.id,
      text: 'Follow up 1',
      createdAt: 1001,
      attachments: [
        {
          name: 'shot.png',
          mimeType: 'image/png',
          isImage: true,
          size: 14,
          dataBase64: imgBase64,
        },
      ],
    })
    expect(
      service.takeQueuedMessage({ terminal: 't1', id: first.id }),
    ).toBeNull()
    expect(fake.getSnapshot().queues?.t1?.items.map((i) => i.id)).toEqual([
      second.id,
    ])
  })

  test('auto-drains FIFO across working -> idle and working -> done with attachment upload, contextPrefix, closeMention, and single-flight lock', async () => {
    const claudeTerm = makeTerminal({
      address: 't1',
      engine: 'claude',
      argv: ['claude'],
      status: { state: 'working', app: 'claude-code' },
      foreground: { pid: 500, name: 'claude', argv: ['claude'], cwd: '/app' },
    })
    const fake = makeFakeQueueClient([claudeTerm])
    const notified: string[] = []
    const service = new HerdrQueueService({
      client: fake.client,
      notifySent: (addr) => notified.push(addr),
    })
    activeServices.push(service)

    const b64 = Buffer.from('abc').toString('base64')
    service.enqueueMessage({
      terminal: 't1',
      text: 'Inspect @src/app.ts',
      contextPrefix: '<open-artifacts>Chart</open-artifacts>',
      attachments: [
        { name: 'a.txt', isImage: false, size: 3, dataBase64: b64 },
      ],
    })
    service.enqueueMessage({
      terminal: 't1',
      text: 'Second follow up @README.md',
    })

    // Defer put so we can fire overlapping idle snapshots and verify single-flight lock.
    fake.setDeferNextPut(true)
    fake.setTerminal({
      ...claudeTerm,
      status: { state: 'idle', app: 'claude-code' },
      status_ms: 2000,
    })
    service.observeSnapshot(fake.getSnapshot())
    service.observeSnapshot(fake.getSnapshot())
    service.observeSnapshot(fake.getSnapshot())

    // Only one put is in-flight; item 2 remains queued.
    expect(fake.putCalls).toHaveLength(1)
    expect(fake.sendCalls).toHaveLength(0)
    expect(fake.getSnapshot().queues?.t1?.items).toHaveLength(1)

    fake.resolvePendingPut()
    await waitFor(() => fake.sendCalls.length === 1, 1000, 'first auto-drain')
    expect(fake.sendCalls[0]).toEqual({
      terminal: 't1',
      text: '<open-artifacts>Chart</open-artifacts>\n\nInspect @src/app.ts\n/tmp/uploads/a.txt',
      opts: undefined,
    })
    expect(notified).toEqual(['t1'])

    // Subsequent stale idle snapshot before the new turn enters working MUST NOT auto-drain item 2!
    service.observeSnapshot(fake.getSnapshot())
    await Bun.sleep(20)
    expect(fake.sendCalls).toHaveLength(1)
    expect(fake.getSnapshot().queues?.t1?.items).toHaveLength(1)

    // Turn 2 enters working, then finishes with `done` -> item 2 auto-drains with closeMention space!
    fake.setTerminal({
      ...claudeTerm,
      turn: 2,
      status: { state: 'working', app: 'claude-code' },
      status_ms: 3000,
    })
    service.observeSnapshot(fake.getSnapshot())
    expect(fake.sendCalls).toHaveLength(1)

    fake.setTerminal({
      ...claudeTerm,
      turn: 2,
      status: { state: 'done', app: 'claude-code' },
      status_ms: 4000,
    })
    service.observeSnapshot(fake.getSnapshot())
    await waitFor(() => fake.sendCalls.length === 2, 1000, 'second auto-drain')
    expect(fake.sendCalls[1]?.text).toBe('Second follow up @README.md ')
    expect(fake.getSnapshot().queues).toBeUndefined()
  })

  test('failure during auto-drain restores item to head and pauses with pausedReason=error until explicit Send now', async () => {
    const term = makeTerminal()
    const fake = makeFakeQueueClient([term])
    const service = new HerdrQueueService({ client: fake.client })
    activeServices.push(service)

    const q1 = service.enqueueMessage({ terminal: 't1', text: 'First' })
    const q2 = service.enqueueMessage({ terminal: 't1', text: 'Second' })

    fake.setFailNextSend(new Error('PTY write failed'))
    fake.setTerminal({ ...term, status: { state: 'idle', app: 'agy' } })
    service.observeSnapshot(fake.getSnapshot())

    await waitFor(
      () => fake.getSnapshot().queues?.t1?.paused === true,
      1000,
      'paused after send error',
    )
    expect(fake.getSnapshot().queues?.t1).toEqual({
      paused: true,
      pausedReason: 'error',
      lastError: 'PTY write failed',
      items: [
        { id: q1.id, text: 'First', createdAt: q1.createdAt, attachments: [] },
        { id: q2.id, text: 'Second', createdAt: q2.createdAt, attachments: [] },
      ],
    })

    // Additional idle snapshots do NOT retry while paused.
    service.observeSnapshot(fake.getSnapshot())
    await Bun.sleep(15)
    expect(fake.sendCalls).toHaveLength(1)

    // Explicit sendQueuedNow resumes paused=false, clears lastError, and sends head cleanly.
    const res = await service.sendQueuedNow({ terminal: 't1' })
    expect(res.dispatched).toBe(true)
    expect(res.steered).toBe(false)
    expect(res.item?.id).toBe(q1.id)
    expect(fake.sendCalls).toHaveLength(2)
    expect(fake.sendCalls[1]?.text).toBe('First')
    expect(fake.getSnapshot().queues?.t1).toEqual({
      paused: false,
      items: [
        { id: q2.id, text: 'Second', createdAt: q2.createdAt, attachments: [] },
      ],
    })
  })

  test('interrupt pauses queued items BEFORE idle transition (3A) and blocked/error transitions pause cleanly', async () => {
    const term = makeTerminal()
    const fake = makeFakeQueueClient([term])
    const service = new HerdrQueueService({ client: fake.client })
    activeServices.push(service)

    const q1 = service.enqueueMessage({ terminal: 't1', text: 'Wait for me' })

    // Simulate Stop (`interrupt`) -> pauseOnInterrupt fires before idle snapshot.
    service.pauseOnInterrupt('t1')
    expect(fake.getSnapshot().queues?.t1?.paused).toBe(true)
    expect(fake.getSnapshot().queues?.t1?.pausedReason).toBe('interrupted')

    fake.setTerminal({ ...term, status: { state: 'idle', app: 'agy' } })
    service.observeSnapshot(fake.getSnapshot())
    await Bun.sleep(15)
    expect(fake.sendCalls).toEqual([])

    // Transitioning to `blocked` updates pausedReason='blocked' and blocks sendQueuedNow.
    fake.setTerminal({
      ...term,
      status: { state: 'blocked', app: 'agy', kind: 'permission' },
    })
    service.observeSnapshot(fake.getSnapshot())
    expect(fake.getSnapshot().queues?.t1?.paused).toBe(true)
    expect(fake.getSnapshot().queues?.t1?.pausedReason).toBe('blocked')
    await expect(
      service.sendQueuedNow({ terminal: 't1', id: q1.id }),
    ).rejects.toThrow(/approval/)

    // Transitioning to `error` marks pausedReason='error' without auto-draining.
    fake.setTerminal({ ...term, status: { state: 'error', app: 'agy' } })
    service.observeSnapshot(fake.getSnapshot())
    expect(fake.getSnapshot().queues?.t1?.paused).toBe(true)
    expect(fake.getSnapshot().queues?.t1?.pausedReason).toBe('error')
    expect(fake.sendCalls).toEqual([])

    // Explicit Send now on `error` resumes and dispatches cleanly.
    const sent = await service.sendQueuedNow({ terminal: 't1', id: q1.id })
    expect(sent.dispatched).toBe(true)
    expect(fake.sendCalls).toHaveLength(1)
    expect(fake.getSnapshot().queues).toBeUndefined()
  })

  test('interrupt arriving mid-upload during auto-drain aborts send and restores sole queued item paused', async () => {
    const term = makeTerminal()
    const fake = makeFakeQueueClient([term])
    const service = new HerdrQueueService({ client: fake.client })
    activeServices.push(service)

    const item = service.enqueueMessage({
      terminal: 't1',
      text: 'Attach then interrupt',
      attachments: [
        {
          name: 'doc.txt',
          isImage: false,
          size: 4,
          dataBase64: Buffer.from('body').toString('base64'),
        },
      ],
    })

    fake.setDeferNextPut(true)
    fake.setTerminal({ ...term, status: { state: 'idle', app: 'agy' } })
    service.observeSnapshot(fake.getSnapshot())
    expect(fake.putCalls).toHaveLength(1)

    // User clicks Stop while the sole item's upload is still in flight.
    service.pauseOnInterrupt('t1')
    fake.resolvePendingPut()
    await waitFor(
      () => fake.getSnapshot().queues?.t1?.paused === true,
      1000,
      'restored paused after mid-upload interrupt',
    )
    expect(fake.sendCalls).toEqual([])
    expect(fake.getSnapshot().queues?.t1?.pausedReason).toBe('interrupted')
    expect(fake.getSnapshot().queues?.t1?.items.map((i) => i.id)).toEqual([
      item.id,
    ])
  })

  test('removeQueuedMessage, clearQueue, terminal finish, and disconnect clean up queues cleanly', () => {
    const t1 = makeTerminal({ address: 't1' })
    const t2 = makeTerminal({ address: 't2' })
    const fake = makeFakeQueueClient([t1, t2])
    const service = new HerdrQueueService({ client: fake.client })
    activeServices.push(service)

    const a = service.enqueueMessage({ terminal: 't1', text: 'A' })
    const b = service.enqueueMessage({ terminal: 't1', text: 'B' })
    service.enqueueMessage({ terminal: 't2', text: 'C' })

    expect(service.removeQueuedMessage({ terminal: 't1', id: 'missing' })).toBe(
      false,
    )
    expect(service.removeQueuedMessage({ terminal: 't1', id: a.id })).toBe(true)
    expect(fake.getSnapshot().queues?.t1?.items.map((i) => i.id)).toEqual([
      b.id,
    ])

    service.clearQueue('t1')
    expect(fake.getSnapshot().queues?.t1).toBeUndefined()
    expect(fake.getSnapshot().queues?.t2?.items).toHaveLength(1)

    // Terminal finishes -> cleaned up automatically.
    fake.setTerminal({ ...t2, state: 'finished' })
    service.observeSnapshot(fake.getSnapshot())
    expect(fake.getSnapshot().queues).toBeUndefined()

    // Re-add on live t1 then disconnect -> clears all queues.
    service.enqueueMessage({ terminal: 't1', text: 'D' })
    expect(fake.getSnapshot().queues?.t1?.items).toHaveLength(1)
    fake.setConnection('disconnected')
    service.observeSnapshot(fake.getSnapshot())
    expect(fake.getSnapshot().queues).toBeUndefined()
  })

  test('native mid-turn Steer covers all 5 engines (agy, claude automatic/raw, codex, pi, vela) and idle guards', async () => {
    // 1. agy while working -> send + keys(['alt+m'])
    const agy = makeTerminal({
      address: 't-agy',
      engine: 'agy',
      argv: ['agy'],
      status: { state: 'working', app: 'agy' },
      foreground: { pid: 10, name: 'agy', argv: ['agy'], cwd: '/app' },
    })
    const fakeAgy = makeFakeQueueClient([agy])
    const agySvc = new HerdrQueueService({ client: fakeAgy.client })
    activeServices.push(agySvc)

    const agyRes = await agySvc.steerMessage({
      terminal: 't-agy',
      text: 'Steer agy',
    })
    expect(agyRes).toEqual({
      dispatched: true,
      steered: true,
      engine: 'agy',
      uploadedPaths: [],
    })
    expect(fakeAgy.sendCalls).toHaveLength(1)
    expect(fakeAgy.keyCalls).toEqual([{ terminal: 't-agy', keys: ['alt+m'] }])

    // 1b. agy idle-guard: becomes idle during send -> skips alt+m!
    fakeAgy.onSendHook = () => {
      fakeAgy.setTerminal({ ...agy, status: { state: 'idle', app: 'agy' } })
    }
    const agyIdleDuring = await agySvc.steerMessage({
      terminal: 't-agy',
      text: 'Turn ended right during send',
    })
    expect(agyIdleDuring.steered).toBe(false)
    expect(fakeAgy.keyCalls).toHaveLength(1)

    // 1c. agy already idle BEFORE send (even if send immediately starts a new working turn) -> skips alt+m!
    fakeAgy.onSendHook = () => {
      fakeAgy.setTerminal({
        ...agy,
        turn: 2,
        status: { state: 'working', app: 'agy' },
      })
    }
    const agyIdleBefore = await agySvc.steerMessage({
      terminal: 't-agy',
      text: 'Already idle before steer',
    })
    expect(agyIdleBefore.steered).toBe(false)
    expect(fakeAgy.keyCalls).toHaveLength(1)

    // 2. claude while working -> send + non-observing resumed attach + Kitty CSI \x1b[13;5u via AUTOMATIC_INPUT + close in finally
    const claude = makeTerminal({
      address: 't-claude',
      engine: 'claude',
      argv: ['claude'],
      status: { state: 'working', app: 'claude-code' },
      foreground: { pid: 20, name: 'claude', argv: ['claude'], cwd: '/app' },
    })
    const fakeClaude = makeFakeQueueClient([claude])
    const claudeSvc = new HerdrQueueService({ client: fakeClaude.client })
    activeServices.push(claudeSvc)

    const claudeAuto = await claudeSvc.steerMessage({
      terminal: 't-claude',
      text: 'Steer claude',
    })
    expect(claudeAuto).toEqual({
      dispatched: true,
      steered: true,
      engine: 'claude',
      uploadedPaths: [],
    })
    expect(fakeClaude.attachCalls).toHaveLength(1)
    expect(fakeClaude.attachCalls[0]?.observe).toBe(false)
    expect(fakeClaude.attachCalls[0]?.resumed).toBe(true)
    expect(fakeClaude.attachCalls[0]?.cols).toBe(120)
    expect(fakeClaude.attachCalls[0]?.rows).toBe(36)
    expect(fakeClaude.attachWrites).toEqual([
      { data: CLAUDE_STEER_CSI, automatic: true },
    ])
    expect(fakeClaude.getAttachClosedCount()).toBe(1)

    // 2b. claude fallback raw write when automaticInput is false
    fakeClaude.setAttachAutomaticInput(false)
    const claudeRaw = await claudeSvc.steerMessage({
      terminal: 't-claude',
      text: 'Steer claude raw',
    })
    expect(claudeRaw.steered).toBe(true)
    expect(fakeClaude.attachWrites[1]).toEqual({
      data: CLAUDE_STEER_CSI,
      automatic: false,
    })
    expect(fakeClaude.getAttachClosedCount()).toBe(2)

    // 2c. claude attach-time idle guard still closes handle without writing CSI
    fakeClaude.setAttachTerminalOverride({
      ...claude,
      status: { state: 'idle', app: 'claude-code' },
    })
    const claudeStaleAttach = await claudeSvc.steerMessage({
      terminal: 't-claude',
      text: 'Stale at attach time',
    })
    expect(claudeStaleAttach.steered).toBe(false)
    expect(fakeClaude.attachWrites).toHaveLength(2)
    expect(fakeClaude.getAttachClosedCount()).toBe(3)
    fakeClaude.setAttachTerminalOverride(null)

    // 2d. Post-send steer-key race guards (Hardening #7): turn advanced OR sendResult.status !== 'working' skips steer keys
    fakeClaude.onSendHook = () => {
      fakeClaude.setTerminal({ ...claude, turn: claude.turn + 1 })
    }
    const claudeTurnMoved = await claudeSvc.steerMessage({
      terminal: 't-claude',
      text: 'Turn advanced right before send',
    })
    expect(claudeTurnMoved.dispatched).toBe(true)
    expect(claudeTurnMoved.steered).toBe(false)
    expect(fakeClaude.attachCalls).toHaveLength(3)
    fakeClaude.onSendHook = undefined
    fakeClaude.setTerminal(claude)

    fakeClaude.setNextSendResultStatus('idle')
    const claudeSendIdle = await claudeSvc.steerMessage({
      terminal: 't-claude',
      text: 'Send reported idle',
    })
    expect(claudeSendIdle.dispatched).toBe(true)
    expect(claudeSendIdle.steered).toBe(false)
    expect(fakeClaude.attachCalls).toHaveLength(3)

    // 2e. Failing Claude attach AFTER client.send succeeds resolves cleanly without throwing (Blocker #3)
    fakeClaude.setFailNextAttach(new Error('attach closed'))
    const claudeAttachErr = await claudeSvc.steerMessage({
      terminal: 't-claude',
      text: 'Delivered then attach fails',
    })
    expect(claudeAttachErr).toEqual({
      dispatched: true,
      steered: false,
      engine: 'claude',
      uploadedPaths: [],
    })

    // 3. codex, pi, vela while working -> direct send IS native steer (zero keys/attach)
    for (const engine of ['codex', 'pi', 'vela'] as const) {
      const term = makeTerminal({
        address: `t-${engine}`,
        engine,
        argv: [engine],
        status: { state: 'working', app: engine },
        foreground: { pid: 30, name: engine, argv: [engine], cwd: '/app' },
      })
      const fake = makeFakeQueueClient([term])
      const svc = new HerdrQueueService({ client: fake.client })
      activeServices.push(svc)

      const res = await svc.steerMessage({
        terminal: `t-${engine}`,
        text: `Steer ${engine}`,
      })
      expect(res).toEqual({
        dispatched: true,
        steered: true,
        engine,
        uploadedPaths: [],
      })
      expect(fake.sendCalls).toHaveLength(1)
      expect(fake.keyCalls).toEqual([])
      expect(fake.attachCalls).toEqual([])
    }
  })

  test('post-send steer-key failure on agy resolves cleanly with steered=false and never re-queues delivered item', async () => {
    const agy = makeTerminal({ address: 't-agy' })
    const fake = makeFakeQueueClient([agy])
    const service = new HerdrQueueService({ client: fake.client })
    activeServices.push(service)

    const item = service.enqueueMessage({
      terminal: 't-agy',
      text: 'Queued steer',
    })
    fake.setFailNextKeys(new Error('keys rpc timeout'))
    const res = await service.sendQueuedNow({ terminal: 't-agy', id: item.id })

    // Because `client.send` already wrote to PTY, resolve cleanly without throwing or re-queuing!
    expect(res.dispatched).toBe(true)
    expect(res.steered).toBe(false)
    expect(res.item?.id).toBe(item.id)
    expect(fake.sendCalls).toHaveLength(1)
    expect(fake.getSnapshot().queues).toBeUndefined()
  })

  test('real herdr-core turn/status semantics: working flushed before send resolves, fast turn, idle turn+1, and stale Turn 0 done', async () => {
    // (a) working flushed BEFORE send resolves (`SendResult.turn === before.turn`) -> Item 2 drains cleanly (no deadlock!)
    const tA = makeTerminal({
      address: 't-a',
      turn: 1,
      status: { state: 'working', app: 'agy' },
    })
    const fakeA = makeFakeQueueClient([tA])
    const svcA = new HerdrQueueService({ client: fakeA.client })
    activeServices.push(svcA)
    svcA.enqueueMessage({ terminal: 't-a', text: 'Item 1' })
    svcA.enqueueMessage({ terminal: 't-a', text: 'Item 2' })

    fakeA.onSendHook = () => {
      fakeA.setTerminal({
        ...tA,
        turn: 1,
        status: { state: 'working', app: 'agy' },
      })
      svcA.observeSnapshot(fakeA.getSnapshot())
    }
    fakeA.setTerminal({ ...tA, turn: 1, status: { state: 'idle', app: 'agy' } })
    svcA.observeSnapshot(fakeA.getSnapshot())
    await waitFor(() => fakeA.sendCalls.length === 1, 1000, 'Item 1 sent')

    // Turn finishes with `done` (even before `turn` increments) -> Item 2 MUST drain!
    fakeA.onSendHook = undefined
    fakeA.setTerminal({ ...tA, turn: 2, status: { state: 'done', app: 'agy' } })
    svcA.observeSnapshot(fakeA.getSnapshot())
    await waitFor(() => fakeA.sendCalls.length === 2, 1000, 'Item 2 drained')
    expect(fakeA.sendCalls.map((c) => c.text)).toEqual(['Item 1', 'Item 2'])
    expect(fakeA.getSnapshot().queues).toBeUndefined()

    // (b) fast turn completes `working -> done` (`turn + 1`) BEFORE `send` resolves -> immediately schedules Item 2!
    const tB = makeTerminal({
      address: 't-b',
      turn: 1,
      status: { state: 'working', app: 'agy' },
    })
    const fakeB = makeFakeQueueClient([tB])
    const svcB = new HerdrQueueService({ client: fakeB.client })
    activeServices.push(svcB)
    svcB.enqueueMessage({ terminal: 't-b', text: 'Fast 1' })
    svcB.enqueueMessage({ terminal: 't-b', text: 'Fast 2' })

    let fastCount = 0
    fakeB.onSendHook = () => {
      fastCount++
      if (fastCount === 1) {
        fakeB.setTerminal({
          ...tB,
          turn: 2,
          status: { state: 'done', app: 'agy' },
        })
        svcB.observeSnapshot(fakeB.getSnapshot())
      }
    }
    fakeB.setTerminal({ ...tB, turn: 1, status: { state: 'idle', app: 'agy' } })
    svcB.observeSnapshot(fakeB.getSnapshot())
    await waitFor(() => fakeB.sendCalls.length === 2, 1000, 'Fast 2 drained')
    expect(fakeB.sendCalls.map((c) => c.text)).toEqual(['Fast 1', 'Fast 2'])

    // (c) `working -> idle` completion (`turn + 1`) without intermediate working event -> clears guard and drains Item 2!
    const tC = makeTerminal({
      address: 't-c',
      turn: 1,
      status: { state: 'working', app: 'agy' },
    })
    const fakeC = makeFakeQueueClient([tC])
    const svcC = new HerdrQueueService({ client: fakeC.client })
    activeServices.push(svcC)
    svcC.enqueueMessage({ terminal: 't-c', text: 'C1' })
    svcC.enqueueMessage({ terminal: 't-c', text: 'C2' })
    fakeC.setTerminal({ ...tC, turn: 1, status: { state: 'idle', app: 'agy' } })
    svcC.observeSnapshot(fakeC.getSnapshot())
    await waitFor(() => fakeC.sendCalls.length === 1, 1000, 'C1 sent')

    fakeC.setTerminal({ ...tC, turn: 2, status: { state: 'idle', app: 'agy' } })
    svcC.observeSnapshot(fakeC.getSnapshot())
    await waitFor(
      () => fakeC.sendCalls.length === 2,
      1000,
      'C2 drained on idle turn+1',
    )
    expect(fakeC.sendCalls.map((c) => c.text)).toEqual(['C1', 'C2'])

    // (d) Turn 0 stale `status: done` arriving before Turn 1 MUST NOT double-fire Item 2 on top of Item 1!
    const tD = makeTerminal({
      address: 't-d',
      turn: 0,
      status: { state: 'working', app: 'agy' },
    })
    const fakeD = makeFakeQueueClient([tD])
    const svcD = new HerdrQueueService({ client: fakeD.client })
    activeServices.push(svcD)
    svcD.enqueueMessage({ terminal: 't-d', text: 'D1' })
    svcD.enqueueMessage({ terminal: 't-d', text: 'D2' })
    fakeD.setTerminal({ ...tD, turn: 0, status: { state: 'idle', app: 'agy' } })
    svcD.observeSnapshot(fakeD.getSnapshot())
    await waitFor(() => fakeD.sendCalls.length === 1, 1000, 'D1 sent')

    // Stale Turn 0 `done` arrives (turn still 0) -> MUST NOT fire D2!
    fakeD.setTerminal({ ...tD, turn: 0, status: { state: 'done', app: 'agy' } })
    svcD.observeSnapshot(fakeD.getSnapshot())
    await Bun.sleep(20)
    expect(fakeD.sendCalls).toHaveLength(1)

    // Turn advances to 1 and completes -> D2 now drains cleanly!
    fakeD.setTerminal({ ...tD, turn: 1, status: { state: 'done', app: 'agy' } })
    svcD.observeSnapshot(fakeD.getSnapshot())
    await waitFor(
      () => fakeD.sendCalls.length === 2,
      1000,
      'D2 drained after turn 1',
    )
    expect(fakeD.sendCalls.map((c) => c.text)).toEqual(['D1', 'D2'])
  })

  test('sole-item in-flight auto-drain and sendQueuedNow never resurrect zombie queues on disconnect or terminal exit', async () => {
    // 1. Disconnect during sole-item in-flight auto-drain
    const t1 = makeTerminal({ address: 't1' })
    const fake1 = makeFakeQueueClient([t1])
    const svc1 = new HerdrQueueService({ client: fake1.client })
    activeServices.push(svc1)

    svc1.enqueueMessage({
      terminal: 't1',
      text: 'Sole auto-drain',
      attachments: [
        {
          name: 'a.txt',
          isImage: false,
          size: 3,
          dataBase64: Buffer.from('abc').toString('base64'),
        },
      ],
    })
    fake1.setDeferNextPut(true)
    fake1.setTerminal({ ...t1, status: { state: 'idle', app: 'agy' } })
    svc1.observeSnapshot(fake1.getSnapshot())
    expect(fake1.putCalls).toHaveLength(1)
    expect(fake1.getSnapshot().queues).toBeUndefined()

    // Disconnect while sole item's upload is in flight, then fail put
    fake1.setConnection('disconnected')
    svc1.observeSnapshot(fake1.getSnapshot())
    fake1.setFailNextPut(new Error('socket closed'))
    fake1.resolvePendingPut()
    await Bun.sleep(20)
    expect(fake1.getSnapshot().queues).toBeUndefined()
    expect(fake1.sendCalls).toEqual([])

    // 2. Terminal finishes during sole-item in-flight sendQueuedNow
    const t2 = makeTerminal({
      address: 't2',
      status: { state: 'idle', app: 'agy' },
    })
    const fake2 = makeFakeQueueClient([t2])
    const svc2 = new HerdrQueueService({ client: fake2.client })
    activeServices.push(svc2)

    svc2.enqueueMessage({ terminal: 't2', text: 'Sole sendQueuedNow' })
    svc2.pauseOnInterrupt('t2')
    fake2.setDeferNextSend(true)
    fake2.setFailNextSend(new Error('terminal exited'))
    const pendingSend = svc2.sendQueuedNow({ terminal: 't2' })
    await waitFor(() => fake2.sendCalls.length === 1, 1000, 'send started')

    fake2.setTerminal({ ...t2, state: 'finished' })
    svc2.observeSnapshot(fake2.getSnapshot())
    fake2.resolvePendingSend()
    await expect(pendingSend).rejects.toThrow(/terminal exited/)
    expect(fake2.getSnapshot().queues).toBeUndefined()
  })

  test('wireText keeps /ui display & Edit text clean while dispatching expanded contract; hardenings #8, #9, #10, #11 hold', async () => {
    const term = makeTerminal({
      address: 't1',
      turn: 1,
      status: { state: 'working', app: 'agy' },
    })
    const fake = makeFakeQueueClient([term])
    const svc = new HerdrQueueService({ client: fake.client })
    activeServices.push(svc)

    // Blocker #6: wireText hidden from snapshot & takeQueuedMessage, sent on dispatch
    const expanded =
      'Build latency estimator\n\n<vela-ui-contract>750 chars</vela-ui-contract>'
    const uiItem = svc.enqueueMessage({
      terminal: 't1',
      text: '/ui latency estimator',
      wireText: expanded,
    })
    expect(fake.getSnapshot().queues?.t1?.items[0]?.text).toBe(
      '/ui latency estimator',
    )
    expect(JSON.stringify(fake.getSnapshot().queues)).not.toContain(
      'vela-ui-contract',
    )
    const taken = svc.takeQueuedMessage({ terminal: 't1', id: uiItem.id })
    expect(taken?.text).toBe('/ui latency estimator')
    expect(JSON.stringify(taken)).not.toContain('vela-ui-contract')

    const uiItem2 = svc.enqueueMessage({
      terminal: 't1',
      text: '/ui latency estimator',
      wireText: expanded,
    })

    // Hardening #8: blocked -> idle keeps paused=true but clears stale pausedReason='blocked'
    fake.setTerminal({
      ...term,
      status: { state: 'blocked', app: 'agy', kind: 'permission' },
    })
    svc.observeSnapshot(fake.getSnapshot())
    expect(fake.getSnapshot().queues?.t1?.pausedReason).toBe('blocked')

    fake.setTerminal({ ...term, status: { state: 'idle', app: 'agy' } })
    svc.observeSnapshot(fake.getSnapshot())
    expect(fake.getSnapshot().queues?.t1?.paused).toBe(true)
    expect(fake.getSnapshot().queues?.t1?.pausedReason).toBeUndefined()

    // Dispatch uiItem2 -> sends expanded wireText!
    await svc.sendQueuedNow({ terminal: 't1', id: uiItem2.id })
    expect(fake.sendCalls[0]?.text).toBe(expanded)

    // Hardening #9: removing the last queued item does NOT clear awaitingNextTurn for the in-progress turn
    const extra = svc.enqueueMessage({ terminal: 't1', text: 'Temp' })
    expect(svc.removeQueuedMessage({ terminal: 't1', id: extra.id })).toBe(true)
    svc.enqueueMessage({ terminal: 't1', text: 'Should wait for turn' })
    svc.observeSnapshot(fake.getSnapshot())
    await Bun.sleep(15)
    expect(fake.sendCalls).toHaveLength(1)

    // Hardening #10: pauseOnInterrupt mid-upload during sendQueuedNow aborts send & restores paused
    svc.clearQueue('t1')
    const attItem = svc.enqueueMessage({
      terminal: 't1',
      text: 'Upload in sendQueuedNow',
      attachments: [
        {
          name: 'f.txt',
          isImage: false,
          size: 2,
          dataBase64: Buffer.from('hi').toString('base64'),
        },
      ],
    })
    svc.pauseOnInterrupt('t1')
    fake.setDeferNextPut(true)
    const sendNowPromise = svc.sendQueuedNow({ terminal: 't1', id: attItem.id })
    await waitFor(() => fake.putCalls.length === 1, 1000, 'sendQueuedNow put')
    svc.pauseOnInterrupt('t1')
    fake.resolvePendingPut()
    const aborted = await sendNowPromise
    expect(aborted.dispatched).toBe(false)
    expect(fake.sendCalls).toHaveLength(1)
    expect(fake.getSnapshot().queues?.t1?.paused).toBe(true)
    expect(fake.getSnapshot().queues?.t1?.pausedReason).toBe('interrupted')
    expect(fake.getSnapshot().queues?.t1?.items.map((i) => i.id)).toEqual([
      attItem.id,
    ])

    // Hardening #11: steerMessage on just-idled terminal guards remaining queued items from double-firing
    svc.clearQueue('t1')
    svc.enqueueMessage({ terminal: 't1', text: 'Queued behind idle steer' })
    svc.pauseOnInterrupt('t1')
    // Unpause by queuing while working, then going idle while steerMessage runs first
    svc.clearQueue('t1')
    fake.setTerminal({
      ...term,
      turn: 3,
      status: { state: 'working', app: 'agy' },
    })
    svc.observeSnapshot(fake.getSnapshot())
    svc.enqueueMessage({ terminal: 't1', text: 'Must wait after idle steer' })
    fake.setTerminal({
      ...term,
      turn: 3,
      status: { state: 'idle', app: 'agy' },
    })
    await svc.steerMessage({ terminal: 't1', text: 'Steer on just-idled' })
    expect(fake.sendCalls).toHaveLength(2)
    // Stale idle snapshot at turn 3 MUST NOT auto-drain queued item on top of the steered turn!
    svc.observeSnapshot(fake.getSnapshot())
    await Bun.sleep(20)
    expect(fake.sendCalls).toHaveLength(2)
    expect(fake.getSnapshot().queues?.t1?.items).toHaveLength(1)
  })

  test('sendQueuedNow revalidates queue after readLiveHerdrTerminal when item is removed or queue is cleared mid-fetch', async () => {
    const term = makeTerminal({
      address: 't1',
      status: { state: 'working', app: 'agy' },
    })
    const fake = makeFakeQueueClient([term])
    const service = new HerdrQueueService({ client: fake.client })
    activeServices.push(service)

    // (a) Removing `first.id` while `client.get` is pending inside `sendQueuedNow({ id: first.id })`
    //     MUST abort with dispatched=false and leave `second` completely untouched!
    const first = service.enqueueMessage({ terminal: 't1', text: 'First item' })
    const second = service.enqueueMessage({
      terminal: 't1',
      text: 'Second item',
    })
    fake.setDeferNextGet(true)
    const pendingById = service.sendQueuedNow({ terminal: 't1', id: first.id })
    await waitFor(() => fake.getCalls.length === 1, 1000, 'first get started')

    expect(service.removeQueuedMessage({ terminal: 't1', id: first.id })).toBe(
      true,
    )
    fake.resolvePendingGet()
    const resA = await pendingById
    expect(resA).toEqual({
      dispatched: false,
      steered: false,
      uploadedPaths: [],
    })
    expect(fake.sendCalls).toEqual([])
    expect(fake.getSnapshot().queues?.t1?.items.map((i) => i.id)).toEqual([
      second.id,
    ])

    // (b) Calling `clearQueue` while `client.get` is pending inside `sendQueuedNow()`
    //     MUST abort cleanly without dispatching detached items!
    fake.setDeferNextGet(true)
    const pendingHead = service.sendQueuedNow({ terminal: 't1' })
    await waitFor(() => fake.getCalls.length === 2, 1000, 'second get started')

    service.clearQueue('t1')
    fake.resolvePendingGet()
    const resB = await pendingHead
    expect(resB).toEqual({
      dispatched: false,
      steered: false,
      uploadedPaths: [],
    })
    expect(fake.sendCalls).toEqual([])
    expect(fake.getSnapshot().queues).toBeUndefined()
  })

  test('steerMessage aborts cleanly before client.send when Stop (pauseOnInterrupt) arrives mid-upload or mid-get', async () => {
    const term = makeTerminal({
      address: 't1',
      status: { state: 'working', app: 'agy' },
    })
    const fake = makeFakeQueueClient([term])
    const service = new HerdrQueueService({ client: fake.client })
    activeServices.push(service)

    // (a) Stop clicked while attachment upload (`client.put`) is pending inside `steerMessage`.
    fake.setDeferNextPut(true)
    const pendingUploadSteer = service.steerMessage({
      terminal: 't1',
      text: 'Steer with file',
      attachments: [
        {
          name: 'shot.png',
          mimeType: 'image/png',
          isImage: true,
          size: 4,
          dataBase64: Buffer.from('data').toString('base64'),
        },
      ],
    })
    await waitFor(() => fake.putCalls.length === 1, 1000, 'steer put started')

    service.pauseOnInterrupt('t1')
    fake.resolvePendingPut()
    const abortedPut = await pendingUploadSteer
    expect(abortedPut).toEqual({
      dispatched: false,
      steered: false,
      engine: null,
      uploadedPaths: ['/tmp/uploads/shot.png'],
    })
    expect(fake.sendCalls).toEqual([])
    expect(fake.keyCalls).toEqual([])

    // (b) Stop clicked while text-only `steerMessage` awaits `client.get`.
    fake.setDeferNextGet(true)
    const pendingGetSteer = service.steerMessage({
      terminal: 't1',
      text: 'Steer text only',
    })
    await waitFor(() => fake.getCalls.length === 1, 1000, 'steer get started')

    service.pauseOnInterrupt('t1')
    fake.resolvePendingGet()
    const abortedGet = await pendingGetSteer
    expect(abortedGet).toEqual({
      dispatched: false,
      steered: false,
      engine: null,
      uploadedPaths: [],
    })
    expect(fake.sendCalls).toEqual([])
  })

  test('IPC validation rejects oversize attachments, bad filenames, and empty payloads', async () => {
    const fake = makeFakeQueueClient([makeTerminal()])
    const service = new HerdrQueueService({ client: fake.client })
    activeServices.push(service)
    const registry = new HerdrAttachRegistry()
    const seen = new SeenTracker<HerdrTerminal>(async () => makeTerminal())
    const sender = makeSender()

    const dispatch = (req: unknown) =>
      dispatchHerdrRequest(
        fake.client as never,
        seen,
        registry,
        sender,
        req,
        undefined,
        { queueService: service },
      )

    await expect(
      dispatch({
        method: 'enqueueMessage',
        input: { terminal: 't1', text: '   ' },
      }),
    ).rejects.toThrow(/requires text/)

    await expect(
      dispatch({
        method: 'enqueueMessage',
        input: {
          terminal: 't1',
          text: 'hi',
          attachments: [
            {
              name: '../escape.txt',
              isImage: false,
              size: 4,
              dataBase64: Buffer.from('test').toString('base64'),
            },
          ],
        },
      }),
    ).rejects.toThrow(/plain filename/)

    await expect(
      dispatch({
        method: 'enqueueMessage',
        input: {
          terminal: 't1',
          text: 'big',
          attachments: [
            {
              name: 'huge.bin',
              isImage: false,
              size: HERDR_MAX_PUT_BYTES + 1,
              dataBase64: Buffer.from('ok').toString('base64'),
            },
          ],
        },
      }),
    ).rejects.toThrow(/attachments\[0\]\.size/)
  })

  test('HerdrRuntime + FakeHerdrCore end-to-end: enqueue, interrupt pause, auto-drain, agy alt+m, and claude AUTOMATIC_INPUT CSI', async () => {
    const core = new FakeHerdrCore()
    activeCores.push(core)
    core.terminals.set(
      't-agy',
      makeTerminalRecord('t-agy', {
        argv: ['agy'],
        status: { state: 'working', app: 'agy' },
        foreground: { pid: 101, name: 'agy', argv: ['agy'], cwd: '/demo' },
      }),
    )
    core.terminals.set(
      't-claude',
      makeTerminalRecord('t-claude', {
        argv: ['claude'],
        status: { state: 'working', app: 'claude-code' },
        foreground: {
          pid: 102,
          name: 'claude',
          argv: ['claude'],
          cwd: '/demo',
        },
      }),
    )
    await core.listen()

    const runtime = createHerdrRuntime({ socketPath: core.socketPath })
    activeRuntimes.push(runtime)
    const snapshots: HerdrSnapshot[] = []
    const unsub = runtime.subscribeSnapshot((s) => snapshots.push(s))

    await waitFor(
      () => runtime.client.getSnapshot().connection === 'connected',
      3000,
      'runtime connected',
    )

    const sender = makeSender(7)

    // 1. Enqueue while working -> zero terminal.send RPCs, snapshot reflects queue.
    await runtime.handleRequest(sender, {
      method: 'enqueueMessage',
      input: { terminal: 't-agy', text: 'Queued on agy' },
    })
    expect(core.calls.filter((c) => c.method === 'terminal.send')).toHaveLength(
      0,
    )
    expect(runtime.client.getSnapshot().queues?.['t-agy']?.items).toHaveLength(
      1,
    )

    // 2. Interrupt via IPC -> pauses queue BEFORE terminal goes idle -> zero auto-drain!
    await runtime.handleRequest(sender, {
      method: 'interrupt',
      terminal: 't-agy',
    })
    expect(runtime.client.getSnapshot().queues?.['t-agy']?.paused).toBe(true)
    expect(runtime.client.getSnapshot().queues?.['t-agy']?.pausedReason).toBe(
      'interrupted',
    )

    const conn = core.latestConnection()
    core.terminals.set('t-agy', {
      ...core.terminals.get('t-agy')!,
      status: { state: 'idle', app: 'agy' },
    })
    conn.sendEvent({
      method: 'event',
      params: {
        seq: ++core.seq,
        type: 'status',
        terminal: 't-agy',
        data: { status: { state: 'idle', app: 'agy' } },
      },
    })
    await waitFor(
      () =>
        runtime.client
          .getSnapshot()
          .terminals.find((t) => t.address === 't-agy')?.status?.state ===
        'idle',
      2000,
      't-agy became idle',
    )
    await Bun.sleep(20)
    expect(core.calls.filter((c) => c.method === 'terminal.send')).toHaveLength(
      0,
    )

    // 3. Send queued now on idle t-agy -> dispatches cleanly without alt+m.
    const sendNowRes = (await runtime.handleRequest(sender, {
      method: 'sendQueuedNow',
      input: { terminal: 't-agy' },
    })) as { dispatched: boolean; steered: boolean }
    expect(sendNowRes.dispatched).toBe(true)
    expect(sendNowRes.steered).toBe(false)
    expect(core.calls.filter((c) => c.method === 'terminal.send')).toHaveLength(
      1,
    )
    expect(core.calls.filter((c) => c.method === 'terminal.keys')).toHaveLength(
      0,
    )

    // 4. Verify observe:true viewer input is dropped by FakeHerdrCore (matching real herdr-core viewers.rs),
    //    whereas Claude steer uses observe:false + resumed:true so AUTOMATIC_INPUT \x1b[13;5u is accepted!
    const obsHandle = await runtime.client.attach(
      { terminal: 't-claude', cols: 120, rows: 40, observe: true },
      { onData: () => {} },
    )
    obsHandle.write('dropped', true)
    await obsHandle.close()
    await Bun.sleep(10)
    expect(core.acceptedViewerInput).toHaveLength(0)

    const claudeSteer = (await runtime.handleRequest(sender, {
      method: 'steerMessage',
      input: { terminal: 't-claude', text: 'Immediate claude steer' },
    })) as { dispatched: boolean; steered: boolean; engine: string }
    expect(claudeSteer.dispatched).toBe(true)
    expect(claudeSteer.steered).toBe(true)
    expect(claudeSteer.engine).toBe('claude')

    const claudeAttachCall = core.calls
      .filter((c) => c.method === 'terminal.attach')
      .at(-1)
    expect(claudeAttachCall?.params.observe).toBe(false)
    expect(claudeAttachCall?.params.resumed).toBe(true)

    await waitFor(
      () =>
        core.acceptedViewerInput.some(
          (entry) =>
            entry.terminal === 't-claude' &&
            entry.kind === FRAME_AUTOMATIC_INPUT &&
            new TextDecoder().decode(entry.payload) === CLAUDE_STEER_CSI,
        ) && core.frames.some((f) => f.kind === FRAME_CLOSE && f.channel > 0),
      2000,
      'claude accepted AUTOMATIC_INPUT steer frame + close',
    )

    // 5. Enqueue on working t-claude, then transition to done -> auto-drains cleanly!
    await runtime.handleRequest(sender, {
      method: 'enqueueMessage',
      input: { terminal: 't-claude', text: 'Auto drain me' },
    })
    const sendsBeforeDrain = core.calls.filter(
      (c) => c.method === 'terminal.send',
    ).length
    core.terminals.set('t-claude', {
      ...core.terminals.get('t-claude')!,
      status: { state: 'done', app: 'claude-code' },
    })
    conn.sendEvent({
      method: 'event',
      params: {
        seq: ++core.seq,
        type: 'status',
        terminal: 't-claude',
        data: { status: { state: 'done', app: 'claude-code' } },
      },
    })
    await waitFor(
      () =>
        core.calls.filter((c) => c.method === 'terminal.send').length ===
        sendsBeforeDrain + 1,
      2000,
      'claude auto-drain',
    )
    expect(
      core.calls.filter((c) => c.method === 'terminal.send').at(-1)?.params
        .text,
    ).toBe('Auto drain me')
    expect(snapshots.some((s) => Boolean(s.queues?.['t-agy']))).toBe(true)

    unsub()
  })
})
