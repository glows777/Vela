import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { type BridgeServer, createBridgeServer } from '../src/bridge/server.ts'
import { HerdrClient } from '../src/main/herdr/client.ts'
import { buildReconciledHerdrSnapshot } from '../src/main/herdr/client-snapshot.ts'
import type { HerdrSnapshot, HerdrTerminal } from '../src/shared/herdr.ts'
import { buildHerdrSidebarTree } from '../src/shared/herdr-projectors/sidebar-tree.ts'
import {
  applyHerdrSnapshotDelta,
  createSnapshotDeltaReceiver,
  createSnapshotDeltaSender,
  diffHerdrSnapshot,
  type HerdrSnapshotDelta,
  type HerdrSnapshotDeltaFrame,
  reconcileHerdrSnapshot,
} from '../src/shared/herdr-snapshot-delta.ts'
import {
  FakeHerdrCore,
  makeTerminalRecord,
  waitFor,
} from './herdr-fake-core.ts'

const activeCores: FakeHerdrCore[] = []
const activeClients: HerdrClient[] = []
const activeBridges: BridgeServer[] = []
const activeSockets: WebSocket[] = []
const tempDirs: string[] = []

function makeTempDir(prefix = 'vh-c3-'): string {
  const dir = mkdtempSync(`/tmp/${prefix}`)
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const ws of activeSockets.splice(0)) {
    try {
      ws.close()
    } catch {}
  }
  for (const bridge of activeBridges.splice(0)) await bridge.dispose()
  for (const client of activeClients.splice(0)) client.stop()
  for (const core of activeCores.splice(0)) await core.close()
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function makeTerminal(overrides: Partial<HerdrTerminal> = {}): HerdrTerminal {
  return {
    address: 't1',
    machine: null,
    engine: 'claude',
    name: null,
    title: 'Agent 1',
    labels: {},
    argv: ['/bin/zsh', '-l'],
    cwd: '/workspace/alpha',
    state: 'live',
    created_ms: 1_000,
    finished_ms: null,
    pid: 100,
    parent: null,
    cols: 80,
    rows: 24,
    keep: true,
    reason: null,
    exit_code: null,
    signal: null,
    turn: 1,
    reported: true,
    status: { state: 'idle', app: 'claude-code' },
    status_ms: 1_000,
    records: {},
    foreground: {
      pid: 200,
      name: 'claude',
      argv: ['claude'],
      cwd: '/workspace/alpha',
    },
    first_message: null,
    template: null,
    identity: '',
    ...overrides,
  }
}

function makeSnapshotWithTree(
  terminals: HerdrTerminal[],
  overrides: Partial<HerdrSnapshot> = {},
): HerdrSnapshot {
  const base: Omit<HerdrSnapshot, 'sidebarTree'> = {
    connection: 'connected',
    socketPath: '/tmp/hc.sock',
    version: '0.1.23',
    coreName: 'herdr-core',
    features: ['automatic_input'],
    terminals,
    machines: [],
    docs: {},
    templates: [],
    herdrAppAvailable: false,
    sessionTitles: {},
    ...overrides,
  }
  return {
    ...base,
    sidebarTree: buildHerdrSidebarTree(base),
  }
}

describe('Slice C3: HerdrClient Topology Delta/Coalescing & Reference Stability', () => {
  test('reconcileHerdrSnapshot preserves === references for unchanged terminals and sidebarTree subtrees', () => {
    const t1 = makeTerminal({
      address: 't1',
      cwd: '/workspace/alpha',
      foreground: {
        pid: 201,
        name: 'claude',
        argv: ['claude'],
        cwd: '/workspace/alpha',
      },
    })
    const t2 = makeTerminal({
      address: 't2',
      title: 'Agent 2',
      cwd: '/workspace/beta',
      foreground: {
        pid: 202,
        name: 'claude',
        argv: ['claude'],
        cwd: '/workspace/beta',
      },
    })
    const t3 = makeTerminal({
      address: 't3',
      title: 'Agent 3',
      cwd: '/workspace/gamma',
      foreground: {
        pid: 203,
        name: 'claude',
        argv: ['claude'],
        cwd: '/workspace/gamma',
      },
    })

    const snap1 = makeSnapshotWithTree([t1, t2, t3])

    // Identical clone -> returns exact same snapshot reference (zero churn!).
    const identicalClone = makeSnapshotWithTree([
      { ...t1 },
      { ...t2 },
      { ...t3 },
    ])
    expect(reconcileHerdrSnapshot(snap1, identicalClone)).toBe(snap1)

    // Single-terminal status/title tick on t2 -> t1 and t3 keep exact === refs in both terminals & sidebarTree!
    const snap2Candidate = makeSnapshotWithTree([
      { ...t1 },
      {
        ...t2,
        title: 'Agent 2 Updated',
        status: { state: 'working', app: 'claude-code' },
        status_ms: 2_000,
      },
      { ...t3 },
    ])
    const snap2 = reconcileHerdrSnapshot(snap1, snap2Candidate)
    expect(snap2).not.toBe(snap1)
    expect(snap2.terminals[0]).toBe(snap1.terminals[0])
    expect(snap2.terminals[1]).not.toBe(snap1.terminals[1])
    expect(snap2.terminals[2]).toBe(snap1.terminals[2])
    const spaces1 = snap1.sidebarTree!.machines[0]!.spaces
    const spaces2 = snap2.sidebarTree!.machines[0]!.spaces
    expect(spaces2).toHaveLength(3)
    expect(spaces2.find((s) => s.folder === '/workspace/alpha')).toBe(
      spaces1.find((s) => s.folder === '/workspace/alpha'),
    )
    expect(spaces2.find((s) => s.folder === '/workspace/gamma')).toBe(
      spaces1.find((s) => s.folder === '/workspace/gamma'),
    )
    expect(spaces2.find((s) => s.folder === '/workspace/beta')).not.toBe(
      spaces1.find((s) => s.folder === '/workspace/beta'),
    )
  })

  test('diffHerdrSnapshot & applyHerdrSnapshotDelta round-trip incremental changes and suppress no-ops', () => {
    const t1 = makeTerminal({ address: 't1', cwd: '/workspace/a' })
    const t2 = makeTerminal({ address: 't2', cwd: '/workspace/b' })
    const s1 = makeSnapshotWithTree([t1, t2], {
      sessionTitles: { t1: 'Initial title' },
      sleeping: {
        t2: {
          agent: 'claude',
          sessionId: '11111111-2222-3333-4444-555555555555',
          sleptAtMs: 500,
          resting: false,
        },
      },
    })

    // No-op diff returns null.
    expect(diffHerdrSnapshot(s1, s1)).toBeNull()

    // Mutate t1, remove t2, add t3, update sleeping & transportRetries & ptyHeadroom.
    const t1Next = { ...t1, turn: 2, title: 'Updated 1' }
    const t3 = makeTerminal({ address: 't3', cwd: '/workspace/c' })
    const s2 = makeSnapshotWithTree([t3, t1Next], {
      sessionTitles: { t1: 'Renamed title', t3: 'New title' },
      transportRetries: {
        t1: {
          attempt: 1,
          maxAttempts: 5,
          nextRetryAtMs: 5_000,
          error: '503 Service Unavailable',
          exhausted: false,
        },
      },
      ptyHeadroom: { used: 420, max: 511, free: 91, reserve: 102, low: true },
    })

    const delta = diffHerdrSnapshot(s1, s2)
    expect(delta).not.toBeNull()
    expect(delta!.lists?.terminals?.upsert?.map((t) => t.address)).toEqual([
      't3',
      't1',
    ])
    expect(delta!.lists?.terminals?.remove).toEqual(['t2'])
    expect(delta!.lists?.terminals?.order).toEqual(['t3', 't1'])
    expect(delta!.unset).toContain('sleeping')

    const applied = applyHerdrSnapshotDelta(s1, delta!)
    expect(applied).toEqual(s2)

    // Sender emits full -> delta -> suppresses no-op -> full after reset().
    const frames: HerdrSnapshotDeltaFrame[] = []
    const sender = createSnapshotDeltaSender((frame) => {
      frames.push(frame)
      return true
    })
    expect(sender.push(s1)).toBe(true)
    expect(sender.push(s1)).toBe(false)
    expect(sender.push(s2)).toBe(true)
    sender.reset()
    expect(sender.push(s2)).toBe(true)
    expect(frames.map((f) => [f.kind, f.seq])).toEqual([
      ['full', 1],
      ['delta', 2],
      ['full', 3],
    ])
  })

  test('buildReconciledHerdrSnapshot overlays sleeping metadata cleanly onto shell terminals', () => {
    const shell = makeTerminal({
      address: 't-sleep',
      engine: 'shell',
      status: null,
      labels: {},
      foreground: { pid: 100, name: 'zsh', argv: ['-zsh'], cwd: '/ws/a' },
    })
    const snap = buildReconciledHerdrSnapshot(null, {
      connection: 'connected',
      socketPath: '/tmp/hc.sock',
      version: '0.1.23',
      coreName: 'herdr-core',
      features: [],
      terminals: [shell],
      machines: [],
      docs: {},
      templates: [],
      herdrAppAvailable: false,
      sessionTitles: {},
      queues: {},
      sleeping: {
        't-sleep': {
          agent: 'claude',
          sessionId: '11111111-2222-3333-4444-555555555555',
          sleptAtMs: 1234,
          resting: true,
          title: 'Sleeping Agent',
        },
      },
      transportRetries: {},
    })
    expect(snap.terminals[0]?.engine).toBe('claude')
    expect(snap.terminals[0]?.labels['vela.session']).toBe(
      'claude:id:11111111-2222-3333-4444-555555555555',
    )
    expect(snap.terminals[0]?.labels['vela.title']).toBe('Sleeping Agent')
  })

  test('HerdrClient coalesces high-frequency status/title bursts while flushing lifecycle events immediately', async () => {
    const dir = makeTempDir('vh-coal-')
    const socketPath = join(dir, 'hc.sock')
    const core = new FakeHerdrCore({ socketPath })
    activeCores.push(core)

    // Seed 12 terminals so delta savings are clear.
    for (let i = 1; i <= 12; i++) {
      const addr = `t${i}`
      core.terminals.set(
        addr,
        makeTerminalRecord(addr, {
          title: `Agent ${i}`,
          cwd: `/workspace/p${i}`,
          status: { state: 'idle', app: 'claude-code' },
        }),
      )
    }
    await core.listen()

    const client = new HerdrClient({
      socketPath,
      snapshotCoalesceMs: 40,
      reconnectBaseMs: 25,
    })
    activeClients.push(client)
    client.start()
    await waitFor(
      () =>
        client.getSnapshot().connection === 'connected' &&
        client.getSnapshot().terminals.length === 12 &&
        '' in client.getSnapshot().docs,
      2_000,
      'client connected with 12 terminals and initial doc settled',
    )

    const deltaEvents: Array<{
      seq: number
      delta: HerdrSnapshotDelta | null
    }> = []
    const fullSnapshots: HerdrSnapshot[] = []
    client.subscribe((s) => fullSnapshots.push(s))
    client.subscribeDelta((u) =>
      deltaEvents.push({ seq: u.seq, delta: u.delta }),
    )

    const conn = core.latestConnection()
    // Burst 20 status/title ticks within 1ms on t1 only.
    for (let i = 1; i <= 20; i++) {
      conn.sendEvent({
        jsonrpc: '2.0',
        method: 'event',
        params: {
          seq: ++core.seq,
          type: 'title',
          terminal: 't1',
          data: { title: `Tick ${i}` },
        },
      })
    }

    await waitFor(
      () =>
        client.getSnapshot().terminals.find((t) => t.address === 't1')
          ?.title === 'Tick 20',
      2_000,
      'final coalesced title applied',
    )
    // 20 rapid ticks must coalesce into <= 3 published updates (leading + trailing).
    expect(fullSnapshots.length).toBeGreaterThanOrEqual(1)
    expect(fullSnapshots.length).toBeLessThanOrEqual(3)
    // Terminal delta only upserts the single changed terminal (`t1`), NOT all 12!
    const lastTermDelta = deltaEvents.findLast((e) =>
      Boolean(e.delta?.lists?.terminals),
    )?.delta
    expect(lastTermDelta).toBeDefined()
    expect(
      lastTermDelta?.lists?.terminals?.upsert?.map((t) => t.address),
    ).toEqual(['t1'])
  })

  test('Mobile Bridge /v1/ws?delta=1 sends compact snapshot_delta frames while standard /v1/ws stays backwards-compatible', async () => {
    const dir = makeTempDir('vh-bridge-delta-')
    const socketPath = join(dir, 'hc.sock')
    const core = new FakeHerdrCore({ socketPath })
    activeCores.push(core)
    for (let i = 1; i <= 15; i++) {
      const addr = `t${i}`
      core.terminals.set(
        addr,
        makeTerminalRecord(addr, {
          title: `Mobile Agent ${i}`,
          cwd: `/workspace/mobile-${i}`,
          status: { state: 'idle', app: 'claude-code' },
        }),
      )
    }
    await core.listen()

    const bridge = await createBridgeServer({
      userDataDir: dir,
      herdrOptions: { socketPath, snapshotCoalesceMs: 10 },
      host: '127.0.0.1',
      port: 0,
    })
    activeBridges.push(bridge)
    const token = bridge.getToken()
    const baseUrl = bridge.baseUrl.replace(/^http/, 'ws')

    const openWs = (path: string) =>
      new Promise<{
        ws: WebSocket
        messages: Array<{ raw: string; parsed: Record<string, unknown> }>
      }>((resolve, reject) => {
        const messages: Array<{
          raw: string
          parsed: Record<string, unknown>
        }> = []
        const ws = new WebSocket(`${baseUrl}${path}`, {
          headers: { Authorization: `Bearer ${token}` },
        } as unknown as string[])
        activeSockets.push(ws)
        ws.onmessage = (ev) => {
          const raw = String(ev.data)
          messages.push({
            raw,
            parsed: JSON.parse(raw) as Record<string, unknown>,
          })
        }
        ws.onopen = () => resolve({ ws, messages })
        ws.onerror = (err) => reject(err)
      })

    const deltaConn = await openWs('/v1/ws?delta=1')
    const legacyConn = await openWs('/v1/ws')

    await waitFor(
      () =>
        deltaConn.messages.some(
          (m) =>
            m.parsed.event === 'snapshot' &&
            ((m.parsed.data as HerdrSnapshot)?.terminals?.length ?? 0) === 15,
        ) &&
        legacyConn.messages.some(
          (m) =>
            m.parsed.event === 'snapshot' &&
            ((m.parsed.data as HerdrSnapshot)?.terminals?.length ?? 0) === 15,
        ),
      3_000,
      'initial 15-terminal snapshots received on both WS clients',
    )

    const initialFullMsg = deltaConn.messages.findLast(
      (m) => m.parsed.event === 'snapshot',
    )!
    const legacyCountBefore = legacyConn.messages.length

    // Mutate only t1's title.
    core.latestConnection().sendEvent({
      jsonrpc: '2.0',
      method: 'event',
      params: {
        seq: ++core.seq,
        type: 'title',
        terminal: 't1',
        data: { title: 'Delta Title Saved' },
      },
    })

    await waitFor(
      () =>
        deltaConn.messages.some(
          (m) =>
            m.parsed.event === 'snapshot_delta' &&
            m.raw.includes('Delta Title Saved'),
        ) &&
        legacyConn.messages.some(
          (m) =>
            m.parsed.event === 'snapshot' &&
            m.raw.includes('Delta Title Saved'),
        ) &&
        legacyConn.messages.length > legacyCountBefore,
      3_000,
      'delta and legacy WS frames received',
    )

    const deltaFrameMsg = deltaConn.messages.findLast(
      (m) => m.parsed.event === 'snapshot_delta',
    )!
    const legacyFrameMsg = legacyConn.messages.at(-1)!
    expect(legacyFrameMsg.parsed.event).toBe('snapshot')

    // Compact delta payload is strictly smaller than full snapshot payload!
    expect(deltaFrameMsg.raw.length).toBeLessThan(initialFullMsg.raw.length)
    expect(deltaFrameMsg.raw.length).toBeLessThan(legacyFrameMsg.raw.length)

    // Replaying the entire stream of full + snapshot_delta frames produces exact match to legacy snapshot!
    let reconstructed: HerdrSnapshot | null = null
    let prevSeq = 0
    for (const msg of deltaConn.messages) {
      if (msg.parsed.event === 'snapshot') {
        reconstructed = msg.parsed.data as HerdrSnapshot
        if (typeof msg.parsed.seq === 'number') prevSeq = msg.parsed.seq
      } else if (msg.parsed.event === 'snapshot_delta' && reconstructed) {
        if (typeof msg.parsed.seq === 'number') {
          expect(msg.parsed.seq).toBeGreaterThan(prevSeq)
          prevSeq = msg.parsed.seq
        }
        reconstructed = applyHerdrSnapshotDelta(
          reconstructed,
          msg.parsed.data as HerdrSnapshotDelta,
        )
      }
    }
    expect(reconstructed).toEqual(legacyFrameMsg.parsed.data as HerdrSnapshot)
  })

  test('createSnapshotDeltaReceiver preserves seq continuity across disconnect/reconnect and drops stale getSnapshot resyncs', async () => {
    const t1 = makeTerminal({ address: 't1', title: 'v1' })
    const s1 = makeSnapshotWithTree([t1])
    const s2 = makeSnapshotWithTree([{ ...t1, title: 'v2' }])
    const sDisconnected = makeSnapshotWithTree([], {
      connection: 'disconnected',
    })
    const sReconnected = makeSnapshotWithTree([{ ...t1, title: 'v3' }])
    const sPostReconnect = makeSnapshotWithTree([{ ...t1, title: 'v4' }])

    const delivered: HerdrSnapshot[] = []
    let fetchCalls = 0
    let resolvePendingFetch: ((snap: HerdrSnapshot) => void) | null = null
    const receiver = createSnapshotDeltaReceiver({
      fetchFull: () => {
        fetchCalls += 1
        return new Promise<HerdrSnapshot>((resolve) => {
          resolvePendingFetch = resolve
        })
      },
      onSnapshot: (snap) => delivered.push(snap),
    })

    const sender = createSnapshotDeltaSender((frame) => {
      receiver.onFrame(frame)
      return true
    })

    // Full connect (seq=1) -> delta (seq=2) -> disconnect full (seq=3) -> reconnect full (seq=4) -> delta (seq=5).
    expect(sender.push(s1)).toBe(true)
    expect(sender.push(s2)).toBe(true)
    expect(sender.push(sDisconnected)).toBe(true)
    expect(sender.push(sReconnected)).toBe(true)
    expect(sender.push(sPostReconnect)).toBe(true)
    expect(fetchCalls).toBe(0)
    expect(receiver.lastSeq).toBe(5)
    expect(delivered.at(-1)?.terminals[0]?.title).toBe('v4')

    // Sequence gap triggers resync; if a newer pushed full frame arrives before fetchFull resolves,
    // the stale resync response MUST be dropped and MUST NOT reset lastSeq.
    receiver.onFrame({
      seq: 9,
      kind: 'delta',
      delta: diffHerdrSnapshot(sPostReconnect, s1)!,
    })
    expect(fetchCalls).toBe(1)
    expect(receiver.lastSeq).toBeNull()
    const staleResolve = resolvePendingFetch!
    resolvePendingFetch = null

    const sNewer = makeSnapshotWithTree([{ ...t1, title: 'v10-newer' }])
    receiver.onFrame({ seq: 10, kind: 'full', snapshot: sNewer })
    expect(receiver.lastSeq).toBe(10)
    expect(delivered.at(-1)?.terminals[0]?.title).toBe('v10-newer')

    // Stale fetchFull resolves now -> ignored!
    staleResolve(s1)
    await Promise.resolve()
    await Promise.resolve()
    expect(receiver.lastSeq).toBe(10)
    expect(delivered.at(-1)?.terminals[0]?.title).toBe('v10-newer')

    // Direct getSnapshot() racing with a newer pushed delta returns the newer pushed snapshot
    // without overwriting lastSeq.
    const getPromise = receiver.getSnapshot()
    const staleGetResolve = resolvePendingFetch!
    resolvePendingFetch = null
    const s11 = makeSnapshotWithTree([{ ...t1, title: 'v11-pushed' }])
    receiver.onFrame({
      seq: 11,
      kind: 'delta',
      delta: diffHerdrSnapshot(sNewer, s11)!,
    })
    staleGetResolve(s1)
    const got = await getPromise
    expect(got.terminals[0]?.title).toBe('v11-pushed')
    expect(receiver.lastSeq).toBe(11)

    // After reset + unanchored getSnapshot(), lastSeq stays null so a stale delta CANNOT apply onto it.
    receiver.reset()
    const freshGet = receiver.getSnapshot()
    resolvePendingFetch!(s1)
    resolvePendingFetch = null
    expect((await freshGet).terminals[0]?.title).toBe('v1')
    expect(receiver.lastSeq).toBeNull()
    const fetchBeforeGap = fetchCalls
    receiver.onFrame({
      seq: 2,
      kind: 'delta',
      delta: diffHerdrSnapshot(s1, s2)!,
    })
    expect(fetchCalls).toBe(fetchBeforeGap + 1)
    resolvePendingFetch?.(s2)
  })
})
