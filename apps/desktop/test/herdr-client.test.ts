import { afterEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { HerdrClient } from '../src/main/herdr/client.ts'
import {
  encodeData,
  FRAME_AUTOMATIC_INPUT,
  FRAME_DATA,
  FRAME_FOCUS,
  FRAME_RESIZE,
} from '../src/main/herdr/framing.ts'
import { applyTerminalEvent } from '../src/main/herdr/model.ts'
import {
  HERDR_APP_DOC,
  type HerdrAttachHandle,
  type HerdrTerminal,
} from '../src/shared/herdr.ts'
import {
  FakeHerdrCore,
  HANDLED,
  makeTerminalRecord,
  waitFor,
} from './herdr-fake-core.ts'

const activeCores: FakeHerdrCore[] = []
const activeClients: HerdrClient[] = []
const activeDirs: string[] = []

function trackCore(core: FakeHerdrCore): FakeHerdrCore {
  activeCores.push(core)
  return core
}

function trackClient(client: HerdrClient): HerdrClient {
  activeClients.push(client)
  return client
}

function makeTempDir(): string {
  const dir = mkdtempSync('/tmp/vh-cli-')
  activeDirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const client of activeClients.splice(0)) client.stop()
  for (const core of activeCores.splice(0)) await core.close()
  for (const dir of activeDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('HerdrClient', () => {
  test('stays disabled when VELA_HERDR_SOCKET=off', async () => {
    const client = trackClient(
      new HerdrClient({ env: { VELA_HERDR_SOCKET: 'off' } }),
    )
    client.start()
    expect(client.getSnapshot().connection).toBe('disabled')
    expect(client.getSnapshot().socketPath).toBeNull()
    await expect(client.get('t1')).rejects.toThrow(/disabled/)
  })

  test('reports unavailable on ENOENT and reconnects when core appears', async () => {
    const dir = makeTempDir()
    const socketPath = join(dir, 'late.sock')
    const client = trackClient(
      new HerdrClient({ socketPath, reconnectBaseMs: 25, reconnectMaxMs: 50 }),
    )
    client.start()
    await waitFor(
      () => client.getSnapshot().connection === 'unavailable',
      2000,
      'unavailable state',
    )

    const core = trackCore(new FakeHerdrCore({ socketPath }))
    await core.listen()
    await waitFor(
      () => client.getSnapshot().connection === 'connected',
      2000,
      'reconnect after socket appears',
    )
  })

  test('reports disconnected on stale ECONNREFUSED socket and recovers', async () => {
    const dir = makeTempDir()
    const socketPath = join(dir, 'stale.sock')
    const created = spawnSync('python3', [
      '-c',
      'import socket,sys; s=socket.socket(socket.AF_UNIX); s.bind(sys.argv[1]); s.listen(1); s.close()',
      socketPath,
    ])
    expect(created.status).toBe(0)

    const client = trackClient(
      new HerdrClient({ socketPath, reconnectBaseMs: 25, reconnectMaxMs: 50 }),
    )
    client.start()
    await waitFor(
      () =>
        client.getSnapshot().connection === 'disconnected' &&
        (client.getSnapshot().error ?? '').includes('stale'),
      2000,
      'stale socket detection',
    )

    unlinkSync(socketPath)
    const core = trackCore(new FakeHerdrCore({ socketPath }))
    await core.listen()
    await waitFor(
      () => client.getSnapshot().connection === 'connected',
      2000,
      'recovery after replacing stale socket',
    )
  })

  test('subscribes unfiltered, loads local + prefixed remote docs, and refetches on doc event', async () => {
    const core = trackCore(new FakeHerdrCore())
    core.seq = 10
    core.terminals.set(
      't1',
      makeTerminalRecord('t1', {
        status: { app: 'claude-code', state: 'idle' },
        turn: 2,
      }),
    )
    core.terminals.set(
      'rohan/t9x',
      makeTerminalRecord('rohan/t9x', {
        status: { app: 'antigravity', state: 'working' },
      }),
    )
    core.machines = [
      {
        name: 'rohan',
        target: 'rohan.local',
        id: 'm1',
        host: 'rohan',
        version: '0.1.23',
        state: 'connected',
      },
      {
        name: 'offline-box',
        target: 'off.local',
        id: 'm2',
        host: 'off',
        version: '0.1.23',
        state: 'unreachable',
      },
    ]
    core.templates = [
      {
        name: 'claude',
        description: 'Claude Code',
        command: 'claude',
        error: null,
      },
    ]
    core.docs.set('', {
      version: 1,
      value: {
        spaces: [
          {
            id: 's1',
            name: 'Local',
            folder: '/repo',
            tabs: [
              {
                id: 'tab1',
                name: 'Main',
                root: { content: { terminal: 't1' } },
              },
            ],
          },
        ],
      },
    })
    core.docs.set('rohan', {
      version: 3,
      value: {
        spaces: [
          {
            id: 'rs1',
            name: 'Remote',
            folder: '/srv/app',
            tabs: [
              {
                id: 'rt1',
                name: 'Split',
                root: {
                  type: 'row',
                  children: [
                    { content: { terminal: 't9x' } },
                    { content: { terminal: 'rohan/t9x' } },
                  ],
                },
              },
            ],
          },
        ],
      },
    })
    await core.listen()

    const client = trackClient(new HerdrClient({ socketPath: core.socketPath }))
    client.start()
    await waitFor(
      () =>
        client.getSnapshot().docs['']?.version === 1 &&
        client.getSnapshot().docs.rohan?.version === 3,
      2000,
      'initial docs loaded',
    )

    const subCall = core.calls.find((c) => c.method === 'events.subscribe')
    expect(subCall?.params).toEqual({})
    // Subscribed before requesting docs.
    const subIdx = core.calls.findIndex((c) => c.method === 'events.subscribe')
    const firstDocIdx = core.calls.findIndex((c) => c.method === 'doc.get')
    expect(subIdx).toBeGreaterThan(0)
    expect(firstDocIdx).toBeGreaterThan(subIdx)
    // Never queries doc.get on unreachable machines.
    expect(
      core.calls.some(
        (c) => c.method === 'doc.get' && c.params.on === 'offline-box',
      ),
    ).toBe(false)

    const snap = client.getSnapshot()
    expect(snap.version).toBe('0.1.23')
    expect(snap.coreName).toBe('test-core')
    expect(snap.templates).toHaveLength(1)
    expect(snap.terminals.find((t) => t.address === 't1')?.engine).toBe(
      'claude',
    )
    expect(snap.terminals.find((t) => t.address === 'rohan/t9x')?.engine).toBe(
      'agy',
    )
    expect(snap.terminals.find((t) => t.address === 'rohan/t9x')?.machine).toBe(
      'rohan',
    )
    expect(snap.docs.rohan?.spaces[0]?.tabs[0]?.terminals).toEqual([
      'rohan/t9x',
    ])

    // Remote doc event triggers refetch of only that machine's doc.
    const localReadsBefore = core.calls.filter(
      (c) => c.method === 'doc.get' && c.params.on === undefined,
    ).length
    core.docs.set('rohan', { version: 4, value: { spaces: [] } })
    core.latestConnection().sendEvent({
      jsonrpc: '2.0',
      method: 'event',
      params: {
        seq: 11,
        type: 'doc',
        machine: 'rohan',
        data: { name: HERDR_APP_DOC, version: 4 },
      },
    })
    await waitFor(
      () => client.getSnapshot().docs.rohan?.version === 4,
      2000,
      'remote doc refetch',
    )
    const localReadsAfter = core.calls.filter(
      (c) => c.method === 'doc.get' && c.params.on === undefined,
    ).length
    expect(localReadsAfter).toBe(localReadsBefore)
  })

  test('applies all terminal events and filters seq <= missed.seq', async () => {
    const core = trackCore(new FakeHerdrCore())
    core.seq = 5
    await core.listen()

    const client = trackClient(new HerdrClient({ socketPath: core.socketPath }))
    client.start()
    await waitFor(() => client.getSnapshot().connection === 'connected')
    const conn = core.latestConnection()

    const sendEv = (
      seq: number,
      type: string,
      terminal: string,
      data: unknown,
    ) =>
      conn.sendEvent({
        jsonrpc: '2.0',
        method: 'event',
        params: { seq, type, terminal, data },
      })

    // Stale event at seq <= 5 is ignored.
    sendEv(5, 'created', 'stale', makeTerminalRecord('stale'))
    sendEv(6, 'created', 't1', makeTerminalRecord('t1'))
    sendEv(7, 'keep', 't1', { keep: true })
    sendEv(8, 'title', 't1', { title: 'Building' })
    sendEv(9, 'size', 't1', { cols: 140, rows: 50 })
    sendEv(10, 'labels', 't1', { labels: { 'herdr.pinned': '1' } })
    sendEv(11, 'status', 't1', {
      status: { state: 'working', app: 'claude-code', progress: 40 },
      records: { r1: { state: 'working' } },
      reported: true,
      status_ms: 1234,
    })
    // Omitting status_ms preserves last known timestamp.
    sendEv(12, 'status', 't1', {
      status: { state: 'idle', app: 'claude-code' },
    })
    sendEv(13, 'turn', 't1', { turn: 4, state: 'idle' })
    sendEv(14, 'foreground', 't1', {
      pid: 42,
      name: 'claude',
      argv: ['claude'],
      cwd: '/repo',
    })
    sendEv(15, 'foreground', 't1', null)
    sendEv(16, 'lost', 't1', {
      reason: 'signaled',
      exit_code: null,
      signal: 9,
      finished_ms: null,
    })

    await waitFor(
      () =>
        client.getSnapshot().terminals.find((t) => t.address === 't1')
          ?.reason === 'signaled',
    )
    const t1 = client.getSnapshot().terminals.find((t) => t.address === 't1')!
    expect(
      client.getSnapshot().terminals.some((t) => t.address === 'stale'),
    ).toBe(false)
    expect(t1.state).toBe('live')
    expect(t1.pid).toBeNull()
    expect(t1.foreground).toBeNull()
    expect(t1.keep).toBe(true)
    expect(t1.title).toBe('Building')
    expect(t1.cols).toBe(140)
    expect(t1.rows).toBe(50)
    expect(t1.labels).toEqual({ 'herdr.pinned': '1' })
    expect(t1.status_ms).toBe(1234)
    expect(t1.turn).toBe(4)

    sendEv(17, 'restarted', 't1', makeTerminalRecord('t1', { pid: 999 }))
    sendEv(18, 'finished', 't1', {
      reason: 'exited',
      exit_code: 0,
      signal: null,
      finished_ms: 9999,
    })
    sendEv(19, 'removed', 't1', {})
    await waitFor(() => client.getSnapshot().terminals.length === 0)

    // `missed` replaces snapshot, drops seq <= missed.seq, applies seq > missed.seq, refetches docs.
    core.docs.set('', { version: 9, value: { spaces: [] } })
    conn.sendEvent({
      jsonrpc: '2.0',
      method: 'missed',
      params: {
        seq: 50,
        terminals: [makeTerminalRecord('t2', { title: 'Fresh' })],
      },
    })
    sendEv(50, 'title', 't2', { title: 'Dropped-Equal' })
    sendEv(49, 'title', 't2', { title: 'Dropped-Old' })
    sendEv(51, 'title', 't2', { title: 'Kept-New' })
    await waitFor(
      () =>
        client.getSnapshot().terminals.find((t) => t.address === 't2')
          ?.title === 'Kept-New' &&
        client.getSnapshot().docs['']?.version === 9,
    )
  })

  test('replenishes CREDIT on event stream past 256 KiB window without stalling', async () => {
    const core = trackCore(new FakeHerdrCore({ initialCredit: 256 * 1024 }))
    core.terminals.set('t1', makeTerminalRecord('t1'))
    await core.listen()

    const client = trackClient(
      new HerdrClient({
        socketPath: core.socketPath,
        eventCreditThresholdBytes: 32 * 1024,
      }),
    )
    client.start()
    await waitFor(() => client.getSnapshot().connection === 'connected')
    const conn = core.latestConnection()

    // Send 80 events × 4 KiB title = ~320 KiB (> 256 KiB initial credit).
    const pad = 'x'.repeat(4096)
    for (let i = 1; i <= 80; i++) {
      conn.sendEvent({
        jsonrpc: '2.0',
        method: 'event',
        params: {
          seq: i,
          type: 'title',
          terminal: 't1',
          data: { title: `${i}:${pad}` },
        },
      })
    }
    await waitFor(
      () =>
        client
          .getSnapshot()
          .terminals.find((t) => t.address === 't1')
          ?.title.startsWith('80:') === true,
      3000,
      'all 80 large events delivered',
    )
    expect(
      conn.creditByChannel.get(conn.eventChannel!) ?? 0,
    ).toBeGreaterThanOrEqual(64 * 1024)
  })

  test('heartbeat watchdog keeps alive on heartbeat and reconnects when silent', async () => {
    const core = trackCore(new FakeHerdrCore())
    await core.listen()

    const client = trackClient(
      new HerdrClient({
        socketPath: core.socketPath,
        heartbeatTimeoutMs: 80,
        reconnectBaseMs: 20,
        reconnectMaxMs: 40,
      }),
    )
    client.start()
    await waitFor(() => client.getSnapshot().connection === 'connected')
    const first = core.latestConnection()

    // Send 3 heartbeats 35ms apart (> 80ms total) and verify same connection stays open.
    for (let i = 0; i < 3; i++) {
      await new Promise((resolve) => setTimeout(resolve, 35))
      first.sendEvent({
        jsonrpc: '2.0',
        method: 'heartbeat',
        params: { seq: 0 },
      })
    }
    expect(core.latestConnection()).toBe(first)

    // Stop sending heartbeats -> disconnects and reconnects on a new connection.
    await waitFor(
      () => core.connections.size === 1 && core.latestConnection() !== first,
      2000,
      'watchdog reconnect',
    )
  })

  test('handles attach early paint, coalescing, manual ack CREDIT, control frames, and AUTOMATIC_INPUT fallback', async () => {
    const core = trackCore(
      new FakeHerdrCore({
        features: ['automatic_input', 'resize_notifications'],
        attachAutomaticInput: true,
        attachEarlyPaint: 'EARLY:',
      }),
    )
    core.terminals.set('t1', makeTerminalRecord('t1'))
    await core.listen()

    const client = trackClient(
      new HerdrClient({
        socketPath: core.socketPath,
        attachFlushMs: 30,
        attachMaxBytes: 64,
      }),
    )
    client.start()
    await waitFor(() => client.getSnapshot().connection === 'connected')

    const dec = new TextDecoder()
    const chunks: string[] = []
    const resizes: Array<[number, number]> = []
    const modes: Array<[string, number | undefined, number | undefined]> = []
    let handleBoundDuringEarly = false
    let handle: HerdrAttachHandle | undefined

    handle = await client.attach(
      {
        terminal: 't1',
        cols: 80,
        rows: 24,
        observe: true,
        resizeNotifications: true,
      },
      {
        onData: (data) => {
          if (chunks.length === 0) handleBoundDuringEarly = handle !== undefined
          chunks.push(dec.decode(data))
        },
        onResize: (c, r) => resizes.push([c, r]),
        onMode: (m, c, r) => modes.push([m, c, r]),
      },
    )
    expect(handle.automaticInput).toBe(true)
    expect(handle.resizeNotifications).toBe(true)

    await waitFor(() => chunks.length === 1)
    expect(chunks).toEqual(['EARLY:'])
    expect(handleBoundDuringEarly).toBe(true)

    // Locate attach channel (the one that isn't eventChannel).
    const conn = core.latestConnection()
    const attachCh = [...conn.streams.keys()].find(
      (c) => c !== conn.eventChannel,
    )!

    // Wait past quiet gap -> next chunk arrives immediately, rapid followers coalesce.
    await new Promise((resolve) => setTimeout(resolve, 40))
    conn.sendStreamData(attachCh, 'A')
    await waitFor(() => chunks.length === 2)
    conn.sendStreamData(attachCh, 'B')
    conn.sendStreamData(attachCh, 'C')
    await waitFor(() => chunks.length === 3)
    expect(chunks).toEqual(['EARLY:', 'A', 'BC'])

    // No CREDIT sent until caller calls ack().
    expect(conn.creditByChannel.get(attachCh) ?? 0).toBe(0)
    handle.ack(9)
    await waitFor(() => conn.creditByChannel.get(attachCh) === 9)

    // Control frames: resize, focus, automatic input vs regular data.
    handle.resize(100, 30)
    handle.focus(true)
    handle.write('auto', true)
    handle.write('human', false)
    await waitFor(
      () => conn.frames.filter((f) => f.channel === attachCh).length >= 5,
    )
    const sent = conn.frames.filter((f) => f.channel === attachCh)
    expect(sent.some((f) => f.kind === FRAME_RESIZE)).toBe(true)
    expect(sent.some((f) => f.kind === FRAME_FOCUS && f.payload[0] === 1)).toBe(
      true,
    )
    expect(
      sent.some(
        (f) =>
          f.kind === FRAME_AUTOMATIC_INPUT && dec.decode(f.payload) === 'auto',
      ),
    ).toBe(true)
    expect(
      sent.some(
        (f) => f.kind === FRAME_DATA && dec.decode(f.payload) === 'human',
      ),
    ).toBe(true)

    // Incoming RESIZE and SIZE_CONTROL flush before firing.
    conn.sendResize(attachCh, 110, 35)
    conn.sendSizeControl(attachCh, 110, 35, true)
    await waitFor(() => resizes.length === 1 && modes.length === 1)
    expect(resizes).toEqual([[110, 35]])
    expect(modes).toEqual([['interactive', 110, 35]])

    await handle.close()

    // Fallback when attach reply disables automatic_input even though hello advertised it.
    core.attachAutomaticInput = false
    core.attachEarlyPaint = undefined
    const h2 = await client.attach(
      { terminal: 't1', cols: 80, rows: 24 },
      { onData: () => {} },
    )
    expect(h2.automaticInput).toBe(false)
    const ch2 = [...conn.streams.keys()].find(
      (c) => c !== conn.eventChannel && c !== attachCh,
    )!
    h2.write('fallback', true)
    await waitFor(() => conn.frames.some((f) => f.channel === ch2))
    const f2 = conn.frames.find((f) => f.channel === ch2)!
    expect(f2.kind).toBe(FRAME_DATA)
    expect(dec.decode(f2.payload)).toBe('fallback')
    await h2.close()

    // Fallback when hello omits automatic_input even if attach reply returns true.
    client.stop()
    const coreNoFeat = trackCore(
      new FakeHerdrCore({ features: [], attachAutomaticInput: true }),
    )
    coreNoFeat.terminals.set('t1', makeTerminalRecord('t1'))
    await coreNoFeat.listen()
    const c2 = trackClient(
      new HerdrClient({ socketPath: coreNoFeat.socketPath }),
    )
    c2.start()
    await waitFor(() => c2.getSnapshot().connection === 'connected')
    const h3 = await c2.attach(
      { terminal: 't1', cols: 80, rows: 24 },
      { onData: () => {} },
    )
    expect(h3.automaticInput).toBe(false)
    const conn3 = coreNoFeat.latestConnection()
    const ch3 = [...conn3.streams.keys()].find((c) => c !== conn3.eventChannel)!
    h3.write('fallback2', true)
    await waitFor(() => conn3.frames.some((f) => f.channel === ch3))
    expect(conn3.frames.find((f) => f.channel === ch3)!.kind).toBe(FRAME_DATA)
    await h3.close()
  })

  test('applyTerminalEvent qualifies unqualified remote terminal addresses when event.machine is set', () => {
    const terminals = new Map<string, HerdrTerminal>()

    // 1. Remote `created` with unqualified record.address qualifies address, machine, and bare parent.
    expect(
      applyTerminalEvent(terminals, {
        type: 'created',
        machine: 'box',
        terminal: 't7',
        data: makeTerminalRecord('t7', {
          parent: 't3',
          status: { state: 'idle', app: 'claude' },
        }),
      }),
    ).toBe(true)
    expect(terminals.has('t7')).toBe(false)
    expect(terminals.get('box/t7')?.address).toBe('box/t7')
    expect(terminals.get('box/t7')?.machine).toBe('box')
    expect(terminals.get('box/t7')?.parent).toBe('box/t3')

    // Empty record.address must be rejected instead of producing `'box/'`.
    expect(
      applyTerminalEvent(terminals, {
        type: 'created',
        machine: 'box',
        terminal: '',
        data: makeTerminalRecord(''),
      }),
    ).toBe(false)
    expect(terminals.has('box/')).toBe(false)
    expect(terminals.has('')).toBe(false)

    // 2. Remote `status`, `turn`, `title`, and `labels` events with unqualified `terminal: 't7'` update `box/t7`.
    expect(
      applyTerminalEvent(terminals, {
        type: 'status',
        machine: 'box',
        terminal: 't7',
        data: {
          status: { state: 'working', app: 'claude', msg: 'Running tests' },
          records: { r1: { state: 'working' } },
          status_ms: 4200,
        },
      }),
    ).toBe(true)
    expect(terminals.get('box/t7')?.status).toEqual({
      state: 'working',
      app: 'claude',
      msg: 'Running tests',
    })
    expect(terminals.get('box/t7')?.status_ms).toBe(4200)

    expect(
      applyTerminalEvent(terminals, {
        type: 'turn',
        machine: 'box',
        terminal: 't7',
        data: { turn: 3 },
      }),
    ).toBe(true)
    expect(terminals.get('box/t7')?.turn).toBe(3)

    expect(
      applyTerminalEvent(terminals, {
        type: 'labels',
        machine: 'box',
        terminal: 't7',
        data: { labels: { 'herdr.seen': '2' } },
      }),
    ).toBe(true)
    expect(terminals.get('box/t7')?.labels).toEqual({ 'herdr.seen': '2' })

    // 3. Remote `labels.record` and `restarted` qualify unqualified record.address and do not double-prefix already-qualified ones.
    expect(
      applyTerminalEvent(terminals, {
        type: 'labels',
        machine: 'box',
        terminal: 't7',
        data: {
          record: makeTerminalRecord('t7', {
            labels: { 'herdr.seen': '3', 'herdr.pinned': '1' },
          }),
        },
      }),
    ).toBe(true)
    expect(terminals.get('box/t7')?.labels).toEqual({
      'herdr.seen': '3',
      'herdr.pinned': '1',
    })
    expect(terminals.get('box/t7')?.machine).toBe('box')

    expect(
      applyTerminalEvent(terminals, {
        type: 'restarted',
        machine: 'box',
        terminal: 't7',
        data: makeTerminalRecord('t7', { pid: 888 }),
      }),
    ).toBe(true)
    expect(terminals.get('box/t7')?.pid).toBe(888)
    expect(terminals.get('box/t7')?.machine).toBe('box')

    // Already-qualified remote address stays single-prefixed and preserves a bare local cross-machine parent.
    expect(
      applyTerminalEvent(terminals, {
        type: 'created',
        machine: 'box',
        terminal: 'box/t8',
        data: makeTerminalRecord('box/t8', { parent: 't1' }),
      }),
    ).toBe(true)
    expect(terminals.get('box/t8')?.machine).toBe('box')
    expect(terminals.get('box/t8')?.parent).toBe('t1')
    expect(
      applyTerminalEvent(terminals, {
        type: 'title',
        machine: 'box',
        terminal: 'box/t8',
        data: { title: 'Already qualified' },
      }),
    ).toBe(true)
    expect(terminals.get('box/t8')?.title).toBe('Already qualified')
    expect(terminals.has('box/box/t8')).toBe(false)

    // 4. Remote `removed` with unqualified `terminal: 't7'` deletes `box/t7`.
    expect(
      applyTerminalEvent(terminals, {
        type: 'removed',
        machine: 'box',
        terminal: 't7',
        data: {},
      }),
    ).toBe(true)
    expect(terminals.has('box/t7')).toBe(false)
  })

  test('attach forwards events.subscribe size and missed updates to onResize when resize_notifications is false', async () => {
    const core = trackCore(
      new FakeHerdrCore({ attachResizeNotifications: false }),
    )
    core.terminals.set('t1', makeTerminalRecord('t1', { cols: 188, rows: 51 }))
    core.terminals.set(
      'box/t9',
      makeTerminalRecord('box/t9', { cols: 160, rows: 42 }),
    )
    await core.listen()

    const client = trackClient(new HerdrClient({ socketPath: core.socketPath }))
    client.start()
    await waitFor(() => client.getSnapshot().connection === 'connected')

    const localSizes: Array<{ cols: number; rows: number }> = []
    const localHandle = await client.attach(
      {
        terminal: 't1',
        cols: 0,
        rows: 0,
        observe: false,
        resizeNotifications: true,
        resumed: true,
      },
      {
        onData: () => {},
        onResize: (cols, rows) => localSizes.push({ cols, rows }),
      },
    )
    expect(localHandle.resizeNotifications).toBe(false)

    const remoteSizes: Array<{ cols: number; rows: number }> = []
    const remoteHandle = await client.attach(
      {
        terminal: 'box/t9',
        cols: 0,
        rows: 0,
        observe: false,
        resizeNotifications: true,
        resumed: true,
      },
      {
        onData: () => {},
        onResize: (cols, rows) => remoteSizes.push({ cols, rows }),
      },
    )

    const conn = core.latestConnection()
    conn.sendEvent({
      jsonrpc: '2.0',
      method: 'event',
      params: {
        seq: 10,
        type: 'size',
        terminal: 't1',
        data: { cols: 145, rows: 29 },
      },
    })
    conn.sendEvent({
      jsonrpc: '2.0',
      method: 'event',
      params: {
        seq: 11,
        type: 'size',
        machine: 'box',
        terminal: 't9',
        data: { cols: 200, rows: 55 },
      },
    })
    await waitFor(() => localSizes.length === 1 && remoteSizes.length === 1)
    expect(localSizes).toEqual([{ cols: 145, rows: 29 }])
    expect(remoteSizes).toEqual([{ cols: 200, rows: 55 }])

    // `missed` snapshot refresh also notifies changed dimensions.
    conn.sendEvent({
      jsonrpc: '2.0',
      method: 'missed',
      params: {
        seq: 20,
        terminals: [
          makeTerminalRecord('t1', { cols: 188, rows: 51 }),
          makeTerminalRecord('box/t9', { cols: 200, rows: 55 }),
        ],
      },
    })
    await waitFor(() => localSizes.length === 2)
    expect(localSizes).toEqual([
      { cols: 145, rows: 29 },
      { cols: 188, rows: 51 },
    ])
    expect(remoteSizes).toEqual([{ cols: 200, rows: 55 }])

    // Closing unregisters the fallback listener.
    await localHandle.close()
    await remoteHandle.close()
    conn.sendEvent({
      jsonrpc: '2.0',
      method: 'event',
      params: {
        seq: 21,
        type: 'size',
        terminal: 't1',
        data: { cols: 120, rows: 40 },
      },
    })
    await waitFor(
      () =>
        client.getSnapshot().terminals.find((t) => t.address === 't1')?.cols ===
        120,
    )
    expect(localSizes).toHaveLength(2)

    // When inline resize_notifications is true, events.subscribe must NOT double-deliver.
    core.attachResizeNotifications = true
    const inlineSizes: Array<{ cols: number; rows: number }> = []
    const inlineHandle = await client.attach(
      {
        terminal: 't1',
        cols: 0,
        rows: 0,
        observe: true,
        resizeNotifications: true,
      },
      {
        onData: () => {},
        onResize: (cols, rows) => inlineSizes.push({ cols, rows }),
      },
    )
    expect(inlineHandle.resizeNotifications).toBe(true)
    conn.sendEvent({
      jsonrpc: '2.0',
      method: 'event',
      params: {
        seq: 22,
        type: 'size',
        terminal: 't1',
        data: { cols: 132, rows: 44 },
      },
    })
    await waitFor(
      () =>
        client.getSnapshot().terminals.find((t) => t.address === 't1')?.cols ===
        132,
    )
    expect(inlineSizes).toEqual([])
    await inlineHandle.close()

    // Streams that do not opt into resizeNotifications must not register fallback listeners.
    core.attachResizeNotifications = false
    const optOutSizes: Array<{ cols: number; rows: number }> = []
    const optOutHandle = await client.attach(
      {
        terminal: 't1',
        cols: 0,
        rows: 0,
        observe: false,
        resizeNotifications: false,
      },
      {
        onData: () => {},
        onResize: (cols, rows) => optOutSizes.push({ cols, rows }),
      },
    )
    conn.sendEvent({
      jsonrpc: '2.0',
      method: 'event',
      params: {
        seq: 23,
        type: 'size',
        terminal: 't1',
        data: { cols: 140, rows: 45 },
      },
    })
    await waitFor(
      () =>
        client.getSnapshot().terminals.find((t) => t.address === 't1')?.cols ===
        140,
    )
    expect(optOutSizes).toEqual([])
    await optOutHandle.close()
    await optOutHandle.close()

    // Buffered coalesced terminal output must flush strictly BEFORE fallback resize notifications.
    const slowClient = trackClient(
      new HerdrClient({ socketPath: core.socketPath, attachFlushMs: 500 }),
    )
    slowClient.start()
    await waitFor(() => slowClient.getSnapshot().connection === 'connected')
    const dec = new TextDecoder()
    const ordered: string[] = []
    const orderedHandle = await slowClient.attach(
      {
        terminal: 't1',
        cols: 0,
        rows: 0,
        observe: false,
        resizeNotifications: true,
        resumed: true,
      },
      {
        onData: (chunk) => ordered.push(`data:${dec.decode(chunk)}`),
        onResize: (cols, rows) => ordered.push(`resize:${cols}x${rows}`),
      },
    )
    const slowConn = core.latestConnection()
    const streamCh = [...slowConn.streams.keys()].find(
      (c) => c !== slowConn.eventChannel,
    )!
    // First chunk flushes immediately via coalescer leading edge; second chunk stays buffered until resize flushes it.
    slowConn.sendStreamData(streamCh, 'A')
    slowConn.sendStreamData(streamCh, 'old-grid-output')
    slowConn.sendEvent({
      jsonrpc: '2.0',
      method: 'event',
      params: {
        seq: 24,
        type: 'size',
        terminal: 't1',
        data: { cols: 120, rows: 30 },
      },
    })
    await waitFor(() => ordered.includes('resize:120x30'))
    expect(ordered).toEqual(['data:A', 'data:old-grid-output', 'resize:120x30'])
    await orderedHandle.close()

    // Same-chunk race: [earlyPaint, attachReply(120x40), sizeEvent(188x51), newGridOutput] in
    // one socket chunk must preserve exact wire order via HerdrTransport's deferred stream queue.
    const sameChunkCore = trackCore(
      new FakeHerdrCore({
        attachResizeNotifications: false,
        onRpc: (call, c) => {
          if (call.method !== 'terminal.attach') return undefined
          const ch = c.allocateChannel({ terminal: 't1', observe: false })
          const earlyPaint = encodeData(ch, 'early-120x40')
          const reply = encodeData(
            0,
            JSON.stringify({
              jsonrpc: '2.0',
              id: call.id,
              result: {
                channel: ch,
                terminal: makeTerminalRecord('t1', { cols: 120, rows: 40 }),
                automatic_input: true,
                resize_notifications: false,
              },
            }),
          )
          const sizeEvent = encodeData(
            c.eventChannel!,
            `${JSON.stringify({
              jsonrpc: '2.0',
              method: 'event',
              params: {
                seq: 30,
                type: 'size',
                terminal: 't1',
                data: { cols: 188, rows: 51 },
              },
            })}\n`,
          )
          const newGridOutput = encodeData(ch, 'new-188x51')
          c.sendRaw(
            Buffer.concat([earlyPaint, reply, sizeEvent, newGridOutput]),
          )
          return HANDLED
        },
      }),
    )
    sameChunkCore.terminals.set(
      't1',
      makeTerminalRecord('t1', { cols: 120, rows: 40 }),
    )
    await sameChunkCore.listen()
    const raceClient = trackClient(
      new HerdrClient({
        socketPath: sameChunkCore.socketPath,
        attachFlushMs: 500,
      }),
    )
    raceClient.start()
    await waitFor(() => raceClient.getSnapshot().connection === 'connected')

    const raceOrder: string[] = []
    const raceHandle = await raceClient.attach(
      {
        terminal: 't1',
        cols: 0,
        rows: 0,
        observe: false,
        resizeNotifications: true,
        resumed: true,
      },
      {
        onData: (chunk) => raceOrder.push(`data:${dec.decode(chunk)}`),
        onResize: (cols, rows) => raceOrder.push(`resize:${cols}x${rows}`),
      },
    )
    expect(raceHandle.terminal.cols).toBe(120)
    expect(raceHandle.terminal.rows).toBe(40)
    await waitFor(() => raceOrder.includes('data:new-188x51'))
    expect(raceOrder).toEqual([
      'data:early-120x40',
      'resize:188x51',
      'data:new-188x51',
    ])
    await raceHandle.close()
  })

  test('drops stale OSC 7501 agent status when a shell terminal returns to its host shell (herdr-core #57)', async () => {
    const core = trackCore(new FakeHerdrCore())
    core.seq = 1
    // 1. Initial subscribe contains a shell back at its own PID with stale agent `done` status.
    core.terminals.set(
      't-stale-shell',
      makeTerminalRecord('t-stale-shell', {
        pid: 100,
        argv: ['/bin/zsh', '-l'],
        status: { state: 'done', app: 'claude-code', msg: 'Finished' },
        records: { '7577': { state: 'idle', msg: 'codex resume abc' } },
        foreground: {
          pid: 100,
          name: 'zsh',
          argv: ['-zsh'],
          cwd: '/repo',
        },
      }),
    )
    // 2. Shell currently running an active agent (`fg.pid !== pid`) keeps its `working` status.
    core.terminals.set(
      't-active-agent',
      makeTerminalRecord('t-active-agent', {
        pid: 200,
        argv: ['/bin/zsh', '-l'],
        status: { state: 'working', app: 'claude-code' },
        foreground: {
          pid: 500,
          name: 'claude',
          argv: ['claude'],
          cwd: '/repo',
        },
      }),
    )
    // 3. Agent running a child bash subshell (`fg.pid !== pid`) must NOT lose its `working` status.
    core.terminals.set(
      't-child-subshell',
      makeTerminalRecord('t-child-subshell', {
        pid: 300,
        argv: ['/bin/zsh', '-l'],
        status: { state: 'working', app: 'claude-code' },
        foreground: {
          pid: 650,
          name: 'bash',
          argv: ['bash', '-c', 'sleep 5'],
          cwd: '/repo',
        },
      }),
    )
    await core.listen()

    const client = trackClient(new HerdrClient({ socketPath: core.socketPath }))
    client.start()
    await waitFor(() => client.getSnapshot().connection === 'connected')

    const snap = client.getSnapshot()
    const staleShell = snap.terminals.find(
      (t) => t.address === 't-stale-shell',
    )!
    expect(staleShell.status).toBeNull()
    expect(staleShell.engine).toBe('zsh')
    // Non-7501 resume records remain intact.
    expect(staleShell.records['7577']?.msg).toBe('codex resume abc')

    const activeAgent = snap.terminals.find(
      (t) => t.address === 't-active-agent',
    )!
    expect(activeAgent.status).toEqual({
      state: 'working',
      app: 'claude-code',
    })
    expect(activeAgent.engine).toBe('claude')

    const childSubshell = snap.terminals.find(
      (t) => t.address === 't-child-subshell',
    )!
    expect(childSubshell.status).toEqual({
      state: 'working',
      app: 'claude-code',
    })

    // 4. When active agent exits back to its shell (`foreground` event returns to `pid: 200`),
    //    stale `working` status is cleared immediately.
    const conn = core.latestConnection()
    conn.sendEvent({
      jsonrpc: '2.0',
      method: 'event',
      params: {
        seq: 2,
        type: 'foreground',
        terminal: 't-active-agent',
        data: { pid: 200, name: 'zsh', argv: ['-zsh'], cwd: '/repo' },
      },
    })
    await waitFor(
      () =>
        client
          .getSnapshot()
          .terminals.find((t) => t.address === 't-active-agent')?.status ===
        null,
    )
    const exitedToShell = client
      .getSnapshot()
      .terminals.find((t) => t.address === 't-active-agent')!
    expect(exitedToShell.engine).toBe('zsh')

    // 5. Late stale `status` event arriving while already back at host shell is also cleared.
    conn.sendEvent({
      jsonrpc: '2.0',
      method: 'event',
      params: {
        seq: 3,
        type: 'status',
        terminal: 't-active-agent',
        data: { status: { state: 'done', app: 'claude-code' } },
      },
    })
    // Send a subsequent title event to synchronize observation.
    conn.sendEvent({
      jsonrpc: '2.0',
      method: 'event',
      params: {
        seq: 4,
        type: 'title',
        terminal: 't-active-agent',
        data: { title: 'zsh' },
      },
    })
    await waitFor(
      () =>
        client
          .getSnapshot()
          .terminals.find((t) => t.address === 't-active-agent')?.title ===
        'zsh',
    )
    expect(
      client.getSnapshot().terminals.find((t) => t.address === 't-active-agent')
        ?.status,
    ).toBeNull()

    // 6. Startup race: when a newly launched agent emits OSC 7501 status right before
    //    `foreground` switches off the host shell, status appears as soon as `foreground` updates.
    conn.sendEvent({
      jsonrpc: '2.0',
      method: 'event',
      params: {
        seq: 5,
        type: 'status',
        terminal: 't-stale-shell',
        data: { status: { state: 'working', app: 'pi' } },
      },
    })
    conn.sendEvent({
      jsonrpc: '2.0',
      method: 'event',
      params: {
        seq: 6,
        type: 'foreground',
        terminal: 't-stale-shell',
        data: { pid: 900, name: 'pi', argv: ['pi'], cwd: '/repo' },
      },
    })
    await waitFor(
      () =>
        client
          .getSnapshot()
          .terminals.find((t) => t.address === 't-stale-shell')?.status
          ?.state === 'working',
    )
    expect(
      client.getSnapshot().terminals.find((t) => t.address === 't-stale-shell')
        ?.engine,
    ).toBe('pi')

    // 7. After agent exits back to host shell, running an unrelated command (e.g. vim)
    //    must NOT resurrect the exited agent's stale status.
    conn.sendEvent({
      jsonrpc: '2.0',
      method: 'event',
      params: {
        seq: 7,
        type: 'foreground',
        terminal: 't-stale-shell',
        data: { pid: 100, name: 'zsh', argv: ['-zsh'], cwd: '/repo' },
      },
    })
    conn.sendEvent({
      jsonrpc: '2.0',
      method: 'event',
      params: {
        seq: 8,
        type: 'foreground',
        terminal: 't-stale-shell',
        data: {
          pid: 950,
          name: 'vim',
          argv: ['vim', 'README.md'],
          cwd: '/repo',
        },
      },
    })
    await waitFor(
      () =>
        client
          .getSnapshot()
          .terminals.find((t) => t.address === 't-stale-shell')?.foreground
          ?.name === 'vim',
    )
    expect(
      client.getSnapshot().terminals.find((t) => t.address === 't-stale-shell')
        ?.status,
    ).toBeNull()
  })
})
