import { afterEach, describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import {
  type BridgeServerHandle,
  createBridgeServer,
} from '../src/bridge/server.ts'
import type { HerdrApprovalClient } from '../src/main/herdr/approval-service.ts'
import type { HerdrIpcSender } from '../src/main/herdr/ipc-dispatch.ts'
import {
  HerdrLiveInteractionService,
  type HerdrLiveInteractionTranscriptService,
} from '../src/main/herdr/live-interaction.ts'
import { createManagedTerminalLifecycle } from '../src/main/herdr/terminal-lifecycle/index.ts'
import {
  registerNotificationHudWindow,
  sendToLiveMainWindows,
} from '../src/main/notification-hud-model.ts'
import type { RemoteHostBridgeClient } from '../src/main/remote-hosts/bridge-client.ts'
import {
  createRemoteHerdrProxy,
  type RemoteHerdrProxy,
} from '../src/main/remote-hosts/herdr-proxy.ts'
import type { RemoteHostRegistry } from '../src/main/remote-hosts/registry.ts'
import type { Message } from '../src/shared/bridge.ts'
import type {
  HerdrApprovalSnapshot,
  HerdrInteractionState,
  HerdrSnapshot,
  HerdrSubagentTranscriptResult,
  HerdrTerminal,
  HerdrTranscriptState,
} from '../src/shared/herdr.ts'
import type { RemoteHostSummary } from '../src/shared/remote-hosts.ts'
import {
  FakeHerdrCore,
  makeTerminalRecord,
  waitFor,
} from './herdr-fake-core.ts'
import {
  cleanupTrackedTempDirs,
  makeSnapshot,
  makeTerminal,
  makeTrackedTempDir,
  makeTranscriptState,
} from './support/fixtures.ts'
import { closeTrackedWebSockets } from './support/test-utils.ts'

const activeServices: HerdrLiveInteractionService[] = []
const activeBridges: BridgeServerHandle[] = []
const activeCores: FakeHerdrCore[] = []
const activeSockets: WebSocket[] = []
const activeProxies: RemoteHerdrProxy[] = []
const tempDirs: string[] = []

afterEach(async () => {
  for (const svc of activeServices.splice(0)) svc.dispose()
  for (const proxy of activeProxies.splice(0)) proxy.dispose()
  await closeTrackedWebSockets(activeSockets)
  for (const bridge of activeBridges.splice(0)) await bridge.dispose()
  for (const core of activeCores.splice(0)) await core.close()
  cleanupTrackedTempDirs(tempDirs)
})

function makeApprovalSnap(
  address: string,
  title: string,
  options: NonNullable<HerdrApprovalSnapshot['parsed']['options']>,
  overrides: Partial<HerdrApprovalSnapshot> = {},
): HerdrApprovalSnapshot {
  return {
    address,
    foregroundPid: 4200,
    turn: 3,
    statusKind: 'question',
    observedAtMs: 1_000,
    promptKey: `key:${title}`,
    parsed: {
      kind: 'question',
      mode: 'numbered',
      title,
      screen: title,
      cursor: 0,
      options,
    },
    ...overrides,
  }
}

function makeFakeHarness(initialTerminals: HerdrTerminal[]) {
  let snapshot: HerdrSnapshot = makeSnapshot(initialTerminals)
  let screenReads = 0
  const screenTextByAddr: Record<string, string> = {}
  const transcriptListeners = new Set<
    (state: HerdrTranscriptState<Message>) => void
  >()
  const transcripts = new Map<string, HerdrTranscriptState<Message>>()
  let refreshTranscriptCount = 0

  const client: HerdrApprovalClient = {
    getSnapshot: () => snapshot,
    get: async (addr) => {
      const found = snapshot.terminals.find((t) => t.address === addr)
      if (!found) throw new Error(`missing ${addr}`)
      return found
    },
    readScreen: async (addr) => {
      screenReads += 1
      return {
        text: screenTextByAddr[addr] ?? '',
        complete: true,
        how: 'screen',
        why: null,
      }
    },
    send: async () => ({ turn: 3, started: true, status: 'working' }),
    keys: async () => ({ turn: 3, status: 'working' }),
    attach: async () => {
      throw new Error('unused attach')
    },
  }

  const lifecycle = createManagedTerminalLifecycle({
    client,
    launchTerminal: async () => {
      throw new Error('unused launch')
    },
  })
  lifecycle.observeSnapshot(snapshot)

  const transcriptService: HerdrLiveInteractionTranscriptService = {
    getTranscript: async (addr, _watch, fresh) => {
      if (fresh) refreshTranscriptCount += 1
      return (
        transcripts.get(addr) ??
        makeTranscriptState(addr, {
          binding: {
            kind: 'file',
            engine: 'claude',
            sessionId: `s-${addr}`,
            source: 'pid',
          },
          messages: [],
        })
      )
    },
    onUpdate: (listener) => {
      transcriptListeners.add(listener)
      return () => transcriptListeners.delete(listener)
    },
  }

  const updateSnapshot = (next: HerdrSnapshot) => {
    snapshot = next
    lifecycle.observeSnapshot(next)
  }

  const emitTranscript = (addr: string, messages: Message[]) => {
    const state = makeTranscriptState(addr, {
      binding: {
        kind: 'file',
        engine: 'claude',
        sessionId: `s-${addr}`,
        source: 'pid',
      },
      messages,
    })
    transcripts.set(addr, state)
    for (const listener of transcriptListeners) listener(state)
  }

  return {
    client,
    lifecycle,
    transcriptService,
    updateSnapshot,
    emitTranscript,
    setScreenText: (addr: string, text: string) => {
      screenTextByAddr[addr] = text
    },
    getScreenReads: () => screenReads,
    getRefreshTranscriptCount: () => refreshTranscriptCount,
  }
}

function makeFakeRemoteProxyHarness() {
  const calls: Array<{ scope: string; payload: Record<string, unknown> }> = []
  let interactionListener: ((state: HerdrInteractionState) => void) | null =
    null
  let statusListener: ((s: { state: string }) => void) | null = null
  let connected = true
  const summary: RemoteHostSummary = {
    id: 'macb',
    name: 'Mac Studio B',
    baseUrl: 'http://127.0.0.1:4747',
    serverId: 'srv-macb',
    source: 'pair_uri',
    addedAt: 1,
    updatedAt: 1,
    hasToken: true,
    tokenStorage: 'private_file',
    status: { state: 'connected', latencyMs: 1, lastConnectedAt: 1 },
  }
  const remoteClient = {
    isConnected: () => connected,
    getSnapshot: () => null,
    on: (event: string, fn: (payload: unknown) => void) => {
      if (event === 'interaction') {
        interactionListener = fn as (state: HerdrInteractionState) => void
      } else if (event === 'status') {
        statusListener = fn as (s: { state: string }) => void
      }
      return () => {}
    },
    request: async (scope: string, payload: Record<string, unknown>) => {
      calls.push({ scope, payload })
      if (payload.method === 'watchInteraction') {
        const terminal = String(payload.terminal ?? 't1')
        return {
          terminal,
          arbitratedState: 'blocked',
          approvalChecked: true,
          approvalSnapshot: makeApprovalSnap(terminal, 'Remote approve?', [
            { number: '1', label: 'Yes', keys: ['1', 'enter'] },
          ]),
          approvalLoading: false,
          approvalError: null,
          unreportedSnapshot: null,
          updatedAtMs: 100,
        }
      }
      if (payload.method === 'watchSubagent') {
        const inp = payload.input as {
          terminal: string
          subagentId: string
          childTerminal?: string
        }
        return {
          terminal: inp.terminal,
          subagentId: inp.subagentId,
          childTerminal: inp.childTerminal,
          loading: false,
          childScreenText: 'remote tail',
          updatedAtMs: 101,
        }
      }
      return undefined
    },
  } as unknown as RemoteHostBridgeClient

  const registry = {
    hasHost: (id: string) => id === 'macb',
    getSummary: (id: string) => (id === 'macb' ? summary : undefined),
    listSummaries: () => [summary],
    getClient: (id: string) => (id === 'macb' ? remoteClient : undefined),
    subscribe: () => () => {},
  } as unknown as RemoteHostRegistry

  const proxy = createRemoteHerdrProxy({ registry })
  activeProxies.push(proxy)
  const mkSender = (id: number): HerdrIpcSender => ({
    id,
    isDestroyed: () => false,
    sendEvent: () => {},
  })
  return {
    proxy,
    calls,
    mkSender,
    localDispatch: async () => ({ local: true }),
    emitInteraction: (s: HerdrInteractionState) => interactionListener?.(s),
    setConnected: (next: boolean) => {
      connected = next
      statusListener?.({ state: next ? 'connected' : 'disconnected' })
    },
  }
}

describe('HerdrLiveInteractionService (Host Live Interaction Push)', () => {
  test('zero background polling for unwatched terminals and single deduplicated poll across multiple clients', async () => {
    const blockedTerm = makeTerminal('t1', {
      engine: 'claude',
      turn: 3,
      foreground: { pid: 4200, name: 'claude', argv: ['claude'], cwd: '/repo' },
      status: { state: 'blocked', app: 'claude-code', kind: 'permission' },
      status_ms: 5_000,
    })
    const harness = makeFakeHarness([blockedTerm])
    let readCalls = 0
    const snap = makeApprovalSnap('t1', 'Allow build?', [
      { number: '1', label: 'Yes', keys: ['1', 'enter'], selected: true },
      { number: '2', label: 'No', keys: ['2', 'enter'] },
    ])

    const svc = new HerdrLiveInteractionService({
      client: harness.client,
      lifecycle: harness.lifecycle,
      transcriptService: harness.transcriptService,
      readApproval: async () => {
        readCalls += 1
        return snap
      },
      pollIntervalMs: 5_000,
    })
    activeServices.push(svc)

    // Unwatched blocked terminal: 0 reads, 0 timers.
    harness.updateSnapshot(makeSnapshot([blockedTerm]))
    await Promise.resolve()
    expect(readCalls).toBe(0)
    expect(svc.getWatchedTerminalCount()).toBe(0)
    expect(svc.getActiveTimerCount()).toBe(0)

    const pushed: HerdrInteractionState<Message>[] = []
    svc.subscribe((state) => pushed.push(state))

    // Desktop (client 1) watches -> triggers ONE read.
    await svc.watchInteraction(1, 't1', { probeUnreported: true })
    await waitFor(
      () =>
        pushed.some((s) => s.approvalChecked && s.approvalSnapshot !== null),
      1_500,
      'client 1 initial push',
    )
    expect(readCalls).toBe(1)

    // iOS Bridge (client -1) joins the SAME terminal -> reuses cached state with 0 extra reads!
    const secondInitial = await svc.watchInteraction(-1, 't1', {
      probeUnreported: true,
    })
    expect(secondInitial.approvalChecked).toBe(true)
    expect(secondInitial.approvalSnapshot?.parsed.title).toBe('Allow build?')
    expect(readCalls).toBe(1)

    // Desktop leaves -> iOS still keeps watch alive.
    svc.unwatchInteraction(1, 't1')
    expect(svc.getWatchedTerminalCount()).toBe(1)

    // iOS leaves -> zero watchers, zero active timers (leaks=0).
    svc.unwatchInteraction(-1, 't1')
    expect(svc.getWatchedTerminalCount()).toBe(0)
    expect(svc.getActiveTimerCount()).toBe(0)
  })

  test('computes authoritative G1 false-blocked arbitration (boxShows, ChatBusy, screenAsk, queuePausedBlocked)', async () => {
    const nowMs = 1_798_500_000_000
    const blockedAgy = makeTerminal('t-agy', {
      engine: 'agy',
      turn: 5,
      foreground: { pid: 500, name: 'agy', argv: ['agy'], cwd: '/repo' },
      status: { state: 'blocked', app: 'agy', kind: 'permission' },
      status_ms: nowMs - 1_000,
    })
    const harness = makeFakeHarness([blockedAgy])
    let nextApproval: HerdrApprovalSnapshot | null = null

    const svc = new HerdrLiveInteractionService({
      client: harness.client,
      lifecycle: harness.lifecycle,
      transcriptService: harness.transcriptService,
      readApproval: async () => nextApproval,
      pollIntervalMs: 5_000,
      now: () => nowMs,
    })
    activeServices.push(svc)

    const pushed: HerdrInteractionState<Message>[] = []
    svc.subscribe((state) => pushed.push(state))

    // 1. boxShows (`readApproval -> null`) with idle transcript -> arbitratedState: 'done'.
    await svc.watchInteraction(1, 't-agy')
    await waitFor(
      () =>
        pushed.some((s) => s.approvalChecked && s.arbitratedState === 'done'),
      1_500,
      'boxShows -> done',
    )

    // 2. Transcript becomes ChatBusy (recent user prompt) while boxShows -> arbitratedState: 'working'.
    harness.emitTranscript('t-agy', [
      {
        id: 'u-busy',
        sessionId: 's-t-agy',
        role: 'user',
        text: 'Implement feature',
        createdAt: new Date(nowMs - 5_000).toISOString(),
      },
    ])
    expect(pushed.at(-1)?.arbitratedState).toBe('working')

    // 3. Recognized screenAsk overrides ChatBusy back to 'blocked'.
    nextApproval = makeApprovalSnap('t-agy', 'Approve write?', [
      { number: '1', label: 'Allow', keys: ['1', 'enter'], selected: true },
    ])
    const refreshedAsk = await svc.refreshInteraction('t-agy')
    expect(refreshedAsk.arbitratedState).toBe('blocked')
    expect(refreshedAsk.approvalSnapshot?.parsed.title).toBe('Approve write?')

    // 4. Queue paused on blocked keeps 'blocked' even when screen returns null.
    nextApproval = null
    harness.updateSnapshot(
      makeSnapshot([blockedAgy], {
        queues: {
          't-agy': {
            items: [],
            paused: true,
            pausedReason: 'blocked',
          },
        },
      }),
    )
    const refreshedQueue = await svc.refreshInteraction('t-agy')
    expect(refreshedQueue.arbitratedState).toBe('blocked')

    // 5. Clearing queue pause restores 'working' (ChatBusy still active), then finished assistant restores 'done'.
    harness.updateSnapshot(makeSnapshot([blockedAgy]))
    expect(pushed.at(-1)?.arbitratedState).toBe('working')

    harness.emitTranscript('t-agy', [
      {
        id: 'a-done',
        sessionId: 's-t-agy',
        role: 'assistant',
        text: 'All done!',
        createdAt: new Date(nowMs - 1_000).toISOString(),
      },
    ])
    expect(pushed.at(-1)?.arbitratedState).toBe('done')
  })

  test('merges scrolled approval option windows on Host and updates promptKey', async () => {
    const blockedTerm = makeTerminal('t-scroll', {
      engine: 'claude',
      turn: 3,
      foreground: { pid: 4200, name: 'claude', argv: ['claude'], cwd: '/repo' },
      status: { state: 'blocked', app: 'claude-code', kind: 'question' },
      status_ms: 8_000,
    })
    const harness = makeFakeHarness([blockedTerm])
    const win1 = makeApprovalSnap('t-scroll', 'Select model', [
      {
        number: '1',
        label: 'Claude Opus',
        keys: ['1', 'enter'],
        selected: true,
      },
      { number: '2', label: 'Claude Sonnet', keys: ['2', 'enter'] },
      { number: '3', label: 'Claude Haiku', keys: ['3', 'enter'] },
    ])
    win1.parsed.moreBelow = 2

    const win2 = makeApprovalSnap('t-scroll', 'Select model', [
      { number: '3', label: 'Claude Haiku', keys: ['3', 'enter'] },
      { number: '4', label: 'GPT-5', keys: ['4', 'enter'], selected: true },
      { number: '5', label: 'Gemini Pro', keys: ['5', 'enter'] },
    ])
    win2.parsed.moreAbove = 2

    let current = win1
    const svc = new HerdrLiveInteractionService({
      client: harness.client,
      lifecycle: harness.lifecycle,
      readApproval: async () => current,
      pollIntervalMs: 5_000,
    })
    activeServices.push(svc)

    const pushed: HerdrInteractionState<Message>[] = []
    svc.subscribe((state) => pushed.push(state))

    await svc.watchInteraction(1, 't-scroll')
    await waitFor(
      () =>
        pushed.some((s) => s.approvalSnapshot?.parsed.options?.length === 3),
      1_500,
      'window 1 loaded',
    )

    current = win2
    const merged = await svc.refreshInteraction('t-scroll')
    expect(
      merged.approvalSnapshot?.parsed.options?.map((o) => o.label),
    ).toEqual([
      'Claude Opus',
      'Claude Sonnet',
      'Claude Haiku',
      'GPT-5',
      'Gemini Pro',
    ])
    expect(merged.approvalSnapshot?.parsed.moreAbove).toBeUndefined()
    expect(merged.approvalSnapshot?.parsed.moreBelow).toBeUndefined()
    expect(merged.approvalSnapshot?.promptKey).toContain('Gemini Pro')
  })

  test('runs Host post-resolveApproval follow-up schedule for Q1->Q2 early stop, 2-null early stop, and in-place toggle', async () => {
    const blockedTerm = makeTerminal('t-multi', {
      engine: 'agy',
      turn: 9,
      foreground: { pid: 4200, name: 'agy', argv: ['agy'], cwd: '/repo' },
      status: { state: 'blocked', app: 'agy', kind: 'question' },
      status_ms: 9_000,
    })
    const harness = makeFakeHarness([blockedTerm])
    const q1 = makeApprovalSnap(
      't-multi',
      'Question 1/2: Colour?',
      [
        { number: '1', label: 'Red', keys: ['1', 'enter'], selected: true },
        { number: '2', label: 'Blue', keys: ['2', 'enter'] },
      ],
      { turn: 9 },
    )
    const q2 = makeApprovalSnap(
      't-multi',
      'Question 2/2: Size?',
      [
        { number: '1', label: 'Small', keys: ['1', 'enter'], selected: true },
        { number: '2', label: 'Large', keys: ['2', 'enter'] },
      ],
      { turn: 9 },
    )

    let followReads = 0
    let mode: 'q1' | 'q2_on_tick3' | 'nulls' | 'in_place' = 'q1'
    const svc = new HerdrLiveInteractionService({
      client: harness.client,
      lifecycle: harness.lifecycle,
      readApproval: async () => {
        if (mode === 'q1') return q1
        followReads += 1
        if (mode === 'q2_on_tick3') {
          return followReads >= 3 ? q2 : q1
        }
        if (mode === 'nulls') return null
        return {
          ...q1,
          parsed: {
            ...q1.parsed,
            options: [
              {
                number: '1',
                label: 'Red',
                keys: ['1', 'enter'],
                checked: true,
              },
              {
                number: '2',
                label: 'Blue',
                keys: ['2', 'enter'],
                checked: false,
              },
            ],
          },
        }
      },
      pollIntervalMs: 5_000,
      followUpDelaysMs: [10, 10, 10, 50],
      inPlaceFollowUpDelaysMs: [10, 10],
    })
    activeServices.push(svc)

    const pushed: HerdrInteractionState<Message>[] = []
    svc.subscribe((state) => pushed.push(state))

    await svc.watchInteraction(1, 't-multi')
    await waitFor(
      () =>
        pushed.some(
          (s) => s.approvalSnapshot?.parsed.title === 'Question 1/2: Colour?',
        ),
      1_500,
      'q1 loaded',
    )

    // Resolving Q1 -> Q2 arrives on tick 3 -> stops early before tick 4!
    mode = 'q2_on_tick3'
    followReads = 0
    svc.notifyApprovalResolved({
      terminal: 't-multi',
      expectedForegroundPid: 4200,
      expectedTurn: 9,
      action: { kind: 'select', optionIndex: 0 },
    })
    await waitFor(
      () =>
        pushed.some(
          (s) => s.approvalSnapshot?.parsed.title === 'Question 2/2: Size?',
        ) && !svc.isFollowUpActive('t-multi'),
      1_500,
      'q2 pushed on tick 3 and follow-up stopped',
    )
    expect(followReads).toBe(3)

    // Resolving Q2 -> 2 consecutive null reads stop early (never reads 3 or 4).
    mode = 'nulls'
    followReads = 0
    svc.notifyApprovalResolved({
      terminal: 't-multi',
      expectedForegroundPid: 4200,
      expectedTurn: 9,
      action: { kind: 'select', optionIndex: 0 },
    })
    await waitFor(
      () => followReads === 2 && !svc.isFollowUpActive('t-multi'),
      1_500,
      '2 null reads stop follow-up',
    )
    expect(followReads).toBe(2)

    // In-place toggle runs exactly 2 shorter ticks.
    mode = 'in_place'
    followReads = 0
    svc.notifyApprovalResolved({
      terminal: 't-multi',
      expectedForegroundPid: 4200,
      expectedTurn: 9,
      action: { kind: 'toggle', optionIndex: 0 },
    })
    await waitFor(
      () => followReads === 2 && !svc.isFollowUpActive('t-multi'),
      1_500,
      '2 in-place reads stop follow-up',
    )
    expect(followReads).toBe(2)
  })

  test('probes unreported dialogs only when watched with probeUnreported, and pushes live watched subagent details until finished', async () => {
    const idleClaude = makeTerminal('t-claude', {
      engine: 'claude',
      turn: 4,
      status: { state: 'done', app: 'claude-code' },
      status_ms: 4_000,
    })
    const childTerm = makeTerminal('t-child', {
      engine: 'codex',
      parent: 't-claude',
      status: { state: 'working', app: 'codex' },
      status_ms: 4_100,
    })
    const harness = makeFakeHarness([idleClaude, childTerm])
    harness.setScreenText('t-child', '\x1b[32mStep 1 running\x1b[0m')

    const unreportedAsk = makeApprovalSnap(
      't-claude',
      'Which DB adapter?',
      [{ number: '1', label: 'SQLite', keys: ['1', 'enter'], primary: true }],
      { unreported: true },
    )
    let unreportedReads = 0
    let subagentReads = 0
    let subagentFinished = false

    const svc = new HerdrLiveInteractionService({
      client: harness.client,
      lifecycle: harness.lifecycle,
      transcriptService: harness.transcriptService,
      subagentTranscriptService: {
        getSubagentTranscript: async (
          input,
        ): Promise<HerdrSubagentTranscriptResult<Message>> => {
          subagentReads += 1
          return {
            status: 'ready',
            toolUseId: input.toolUseId,
            engine: 'claude',
            agentType: 'Explore',
            finished: subagentFinished,
            messages: [
              {
                id: `m-${subagentReads}`,
                sessionId: 'sub',
                role: 'assistant',
                text: `Subagent output v${subagentReads}`,
                createdAt: '2026-12-31T00:00:00.000Z',
              },
            ],
            totalLines: subagentReads,
            hasEarlier: false,
          }
        },
      },
      readApproval: async (_addr, opts) => {
        if (opts?.probeUnreported) {
          unreportedReads += 1
          return unreportedAsk
        }
        return null
      },
      pollIntervalMs: 35,
      subagentPollIntervalMs: 35,
    })
    activeServices.push(svc)

    const pushed: HerdrInteractionState<Message>[] = []
    svc.subscribe((state) => pushed.push(state))

    // Watching with probeUnreported: false does NOT probe unreported dialogs or arm timers.
    await svc.watchInteraction(1, 't-claude', { probeUnreported: false })
    await Promise.resolve()
    expect(unreportedReads).toBe(0)
    expect(svc.getActiveTimerCount()).toBe(0)

    // Upgrading to probeUnreported: true discovers unreported dialog and pushes it!
    await svc.watchInteraction(1, 't-claude', { probeUnreported: true })
    await waitFor(
      () =>
        pushed.some(
          (s) => s.unreportedSnapshot?.parsed.title === 'Which DB adapter?',
        ),
      1_500,
      'unreported dialog pushed',
    )

    const subReq = {
      terminal: 't-claude',
      subagentId: 'tool:tu-1',
      toolUseId: 'tu-1',
    }
    expect((await svc.watchSubagent(1, subReq)).transcript?.totalLines).toBe(1)
    expect((await svc.watchSubagent(2, subReq)).transcript?.totalLines).toBe(1)
    expect(subagentReads).toBe(1)

    await waitFor(
      () =>
        pushed.some(
          (s) =>
            (s.subagentDetails?.['tool:tu-1']?.transcript?.totalLines ?? 0) >=
            2,
        ),
      1_500,
      'sidechain live push update',
    )
    expect(harness.getRefreshTranscriptCount()).toBeGreaterThanOrEqual(1)

    // Once subagent finishes, Host stops polling it automatically.
    subagentFinished = true
    await waitFor(
      () =>
        pushed.some(
          (s) =>
            s.subagentDetails?.['tool:tu-1']?.transcript?.finished === true,
        ) && svc.getActiveSubagentTimerCount() === 0,
      1_500,
      'sidechain finished push and timer stopped',
    )
    expect(svc.getActiveSubagentTimerCount()).toBe(0)

    // Watching child terminal strips ANSI and pushes updates while child is working.
    const childInit = await svc.watchSubagent(1, {
      terminal: 't-claude',
      subagentId: 'term:t-child',
      childTerminal: 't-child',
    })
    expect(childInit.childScreenText).toBe('Step 1 running')
    harness.setScreenText('t-child', '\x1b[32mStep 2 done\x1b[0m')
    await waitFor(
      () =>
        pushed.some(
          (s) =>
            s.subagentDetails?.['term:t-child']?.childScreenText ===
            'Step 2 done',
        ),
      1_500,
      'child screen push update',
    )

    // Pause suspends all timers; lifecycle terminal_removed tears down cleanly with 0 timers!
    svc.setPaused(true)
    expect(svc.getActiveTimerCount()).toBe(0)
    svc.setPaused(false)
    harness.lifecycle.forgetTerminal('t-claude', { reason: 'removed' })
    expect(svc.getWatchedTerminalCount()).toBe(0)
    expect(svc.getActiveTimerCount()).toBe(0)
  })

  test('streams Host interaction pushes over Mobile Bridge WS and cleans up on client disconnect (leaks=0)', async () => {
    const dir = makeTrackedTempDir(tempDirs, 'vela-bridge-int-', {
      realpath: true,
    })
    const core = new FakeHerdrCore()
    activeCores.push(core)
    const rec = makeTerminalRecord('t-bridge', {
      argv: ['claude'],
      cwd: dir,
      state: 'live',
      turn: 2,
      reported: true,
      screen: 'Do you want to proceed?\n❯ 1. Yes\n  2. No\nEsc to cancel',
      status: {
        state: 'blocked',
        app: 'claude-code',
        kind: 'permission',
        msg: 'Allow command?',
      },
      foreground: {
        pid: 777,
        name: 'claude',
        argv: ['claude'],
        cwd: dir,
      },
    })
    core.terminals.set('t-bridge', rec)
    await core.listen()

    const bridge = await createBridgeServer({
      enableProjects: false,
      heartbeatIntervalMs: 0,
      host: '127.0.0.1',
      port: 0,
      serverName: 'Interaction Bridge Host',
      userDataDir: join(dir, 'userdata'),
      velaAgentDir: join(dir, 'agent'),
      configOptions: { configPath: join(dir, 'mobile-bridge.json') },
      herdrOptions: { socketPath: core.socketPath, home: dir },
    })
    activeBridges.push(bridge)

    await waitFor(
      () => bridge.runtime.client.getSnapshot().connection === 'connected',
      3_000,
      'bridge connected to fake hc',
    )

    const ws = new WebSocket(`${bridge.baseUrl.replace(/^http/, 'ws')}/v1/ws`, {
      headers: { Authorization: `Bearer ${bridge.config.token}` },
    } as unknown as string[])
    activeSockets.push(ws)

    const responses = new Map<string, { ok: boolean; data?: unknown }>()
    const interactionEvents: HerdrInteractionState<Message>[] = []

    await new Promise<void>((resolve, reject) => {
      ws.addEventListener('open', () => resolve(), { once: true })
      ws.addEventListener('error', (err) => reject(err), { once: true })
      ws.addEventListener('message', (ev) => {
        if (typeof ev.data !== 'string') return
        const frame = JSON.parse(ev.data) as Record<string, unknown>
        if (frame.type === 'res' && typeof frame.id === 'string') {
          responses.set(frame.id, frame as { ok: boolean; data?: unknown })
        } else if (frame.type === 'event' && frame.event === 'interaction') {
          interactionEvents.push(
            frame.data as unknown as HerdrInteractionState<Message>,
          )
        }
      })
    })

    const rpc = async (id: string, payload: Record<string, unknown>) => {
      ws.send(JSON.stringify({ type: 'req', id, scope: 'herdr', payload }))
      await waitFor(() => responses.has(id), 3_000, `rpc ${id}`)
      return responses.get(id)!
    }

    const watchRes = await rpc('w1', {
      method: 'watchInteraction',
      terminal: 't-bridge',
      probeUnreported: true,
    })
    expect(watchRes.ok).toBe(true)

    await waitFor(
      () =>
        interactionEvents.some(
          (e) =>
            e.terminal === 't-bridge' &&
            e.approvalSnapshot?.parsed.title === 'Do you want to proceed?',
        ),
      3_000,
      'bridge pushed approval interaction state',
    )

    // Resolve Q1, then transition live screen to Q2 -> Host pushes Q2 via follow-up schedule!
    const snap = interactionEvents.find(
      (e) => e.approvalSnapshot,
    )?.approvalSnapshot
    if (!snap) throw new Error('expected approvalSnapshot')
    const resolveRes = await rpc('r1', {
      method: 'resolveApproval',
      input: {
        terminal: 't-bridge',
        expectedForegroundPid: snap.foregroundPid,
        expectedTurn: snap.turn,
        action: { kind: 'keys', keys: ['1', 'enter'] },
      },
    })
    expect(resolveRes.ok).toBe(true)
    rec.screen = 'Question 2/2: Ship it?\n❯ 1. Ship\n  2. Hold\nEsc to cancel'

    await waitFor(
      () =>
        interactionEvents.some(
          (e) => e.approvalSnapshot?.parsed.title === 'Question 2/2: Ship it?',
        ),
      3_000,
      'bridge pushed Q2 follow-up',
    )

    // Closing WS disconnects client and leaves 0 watchers and 0 active timers.
    ws.close()
    await waitFor(
      () =>
        bridge.runtime.liveInteractionService.getWatchedTerminalCount() === 0 &&
        bridge.runtime.liveInteractionService.getActiveTimerCount() === 0,
      3_000,
      'bridge disconnect cleaned interaction watchers',
    )
  }, 15_000)

  test('RemoteHerdrProxy rewrites interaction & subagent watch/push addresses and unwatches on closeSender', async () => {
    const { proxy, calls, mkSender, localDispatch, emitInteraction } =
      makeFakeRemoteProxyHarness()
    const sender = mkSender(9)

    const watched = (await proxy.interceptHerdrRequest(
      sender,
      {
        method: 'watchInteraction',
        terminal: 'bridge:macb:t1',
        probeUnreported: true,
      },
      localDispatch,
    )) as HerdrInteractionState
    expect(watched.terminal).toBe('bridge:macb:t1')
    expect(watched.approvalSnapshot?.address).toBe('bridge:macb:t1')
    expect(calls[0]?.payload).toEqual({
      method: 'watchInteraction',
      terminal: 't1',
      probeUnreported: true,
    })

    const sub = (await proxy.interceptHerdrRequest(
      sender,
      {
        method: 'watchSubagent',
        input: {
          terminal: 'bridge:macb:t1',
          subagentId: 'term:t-sub',
          childTerminal: 'bridge:macb:t-sub',
        },
      },
      localDispatch,
    )) as { terminal: string; childTerminal?: string }
    expect(sub.terminal).toBe('bridge:macb:t1')
    expect(sub.childTerminal).toBe('bridge:macb:t-sub')
    expect(calls[1]?.payload).toEqual({
      method: 'watchSubagent',
      input: {
        terminal: 't1',
        subagentId: 'term:t-sub',
        childTerminal: 't-sub',
      },
    })

    const receivedPush: HerdrInteractionState[] = []
    proxy.subscribeInteraction((state) => receivedPush.push(state))
    emitInteraction({
      terminal: 't1',
      arbitratedState: 'done',
      approvalChecked: true,
      approvalSnapshot: null,
      approvalLoading: false,
      approvalError: null,
      unreportedSnapshot: null,
      subagentDetails: {
        'term:t-sub': {
          terminal: 't1',
          subagentId: 'term:t-sub',
          childTerminal: 't-sub',
          loading: false,
          childScreenText: 'updated remote tail',
          updatedAtMs: 102,
        },
      },
      updatedAtMs: 102,
    })
    expect(receivedPush).toHaveLength(1)
    expect(receivedPush[0]?.terminal).toBe('bridge:macb:t1')
    expect(
      receivedPush[0]?.subagentDetails?.['term:t-sub']?.childTerminal,
    ).toBe('bridge:macb:t-sub')

    proxy.closeSender(sender.id)
    await waitFor(
      () =>
        calls.some((c) => c.payload.method === 'unwatchInteraction') &&
        calls.some((c) => c.payload.method === 'unwatchSubagent'),
      1_500,
      'closeSender unwatched remote interaction & subagent',
    )
  })

  test('watermark change mid-flight never stalls blocked/unreported polls or sticks approvalLoading', async () => {
    const mkRace = (turn: number, state: 'blocked' | 'done', ms: number) =>
      makeTerminal('t-race', {
        engine: 'claude',
        turn,
        status:
          state === 'blocked'
            ? { state, app: 'claude-code', kind: 'permission' }
            : { state, app: 'claude-code' },
        status_ms: ms,
      })
    const opts1 = [{ number: '1', label: 'Yes', keys: ['1', 'enter'] }]
    const snap1 = makeApprovalSnap('t-race', 'Old Q1?', opts1)
    const snap2 = makeApprovalSnap('t-race', 'Fresh Q2?', opts1)
    const unreported2 = makeApprovalSnap('t-race', 'Fresh unreported?', opts1, {
      unreported: true,
    })
    const harness = makeFakeHarness([mkRace(1, 'blocked', 1_000)])
    let resolveDeferredBlocked1!: (v: HerdrApprovalSnapshot | null) => void
    let resolveDeferredUnreported1!: (v: HerdrApprovalSnapshot | null) => void
    let blockedCalls = 0
    let unreportedCalls = 0

    const svc = new HerdrLiveInteractionService({
      client: harness.client,
      lifecycle: harness.lifecycle,
      transcriptService: harness.transcriptService,
      readApproval: async (_addr, opts) => {
        if (opts?.probeUnreported) {
          unreportedCalls += 1
          return unreportedCalls === 1
            ? await new Promise<HerdrApprovalSnapshot | null>((r) => {
                resolveDeferredUnreported1 = r
              })
            : unreported2
        }
        blockedCalls += 1
        return blockedCalls === 1
          ? await new Promise<HerdrApprovalSnapshot | null>((r) => {
              resolveDeferredBlocked1 = r
            })
          : snap2
      },
      pollIntervalMs: 5_000,
    })
    activeServices.push(svc)

    const pushed: HerdrInteractionState<Message>[] = []
    svc.subscribe((s) => pushed.push(s))

    const watchPromise = svc.watchInteraction(1, 't-race', {
      probeUnreported: true,
    })
    await waitFor(() => blockedCalls === 1, 1_500, 'work1 started')

    harness.updateSnapshot(makeSnapshot([mkRace(2, 'blocked', 2_000)]))
    await waitFor(
      () =>
        pushed.some(
          (s) =>
            s.approvalSnapshot?.parsed.title === 'Fresh Q2?' &&
            !s.approvalLoading,
        ),
      1_500,
      'work2 resolved turn=2 without waiting for stale work1',
    )
    expect(blockedCalls).toBe(2)
    expect(svc.getActiveTimerCount()).toBeGreaterThanOrEqual(1)

    resolveDeferredBlocked1(snap1)
    await watchPromise
    expect(pushed.at(-1)?.approvalSnapshot?.parsed.title).toBe('Fresh Q2?')

    harness.updateSnapshot(makeSnapshot([mkRace(2, 'done', 3_000)]))
    await waitFor(() => unreportedCalls === 1, 1_500, 'unreported1 started')
    harness.updateSnapshot(makeSnapshot([mkRace(3, 'done', 4_000)]))
    await waitFor(
      () =>
        pushed.some(
          (s) => s.unreportedSnapshot?.parsed.title === 'Fresh unreported?',
        ),
      1_500,
      'unreported2 resolved without stalling on stale unreported1',
    )
    resolveDeferredUnreported1(null)
    await Promise.resolve()
    expect(pushed.at(-1)?.unreportedSnapshot?.parsed.title).toBe(
      'Fresh unreported?',
    )
  })

  test('RemoteHerdrProxy merges probeUnreported across senders, replays subagents on reconnect, and ipc broadcasts to hidden live windows', async () => {
    const { proxy, calls, mkSender, localDispatch, setConnected } =
      makeFakeRemoteProxyHarness()

    // Sender 1 watches with true, Sender 2 with false -> combined OR stays true; unwatching Sender 1 downgrades to false.
    const wReq = (probeUnreported: boolean) => ({
      method: 'watchInteraction',
      terminal: 'bridge:macb:t1',
      probeUnreported,
    })
    await proxy.interceptHerdrRequest(mkSender(1), wReq(true), localDispatch)
    await proxy.interceptHerdrRequest(mkSender(2), wReq(false), localDispatch)
    expect(calls[1]?.payload).toEqual({
      method: 'watchInteraction',
      terminal: 't1',
      probeUnreported: true,
    })

    await proxy.interceptHerdrRequest(
      mkSender(1),
      { method: 'unwatchInteraction', terminal: 'bridge:macb:t1' },
      localDispatch,
    )
    expect(calls[2]?.payload).toEqual({
      method: 'watchInteraction',
      terminal: 't1',
      probeUnreported: false,
    })

    await proxy.interceptHerdrRequest(mkSender(3), wReq(true), localDispatch)
    proxy.closeSender(3)
    await waitFor(
      () =>
        calls.length >= 5 &&
        calls.at(-1)?.payload.method === 'watchInteraction' &&
        calls.at(-1)?.payload.probeUnreported === false,
      1_500,
      'closeSender downgraded combined probeUnreported',
    )

    // Subagent watch on a second terminal (subagent-only) + reconnect replays watchSubagent and emits prefixed detail!
    await proxy.interceptHerdrRequest(
      mkSender(2),
      {
        method: 'watchSubagent',
        input: {
          terminal: 'bridge:macb:t2',
          subagentId: 'term:t-child',
          childTerminal: 'bridge:macb:t-child',
        },
      },
      localDispatch,
    )
    const pushed: HerdrInteractionState[] = []
    proxy.subscribeInteraction((s) => pushed.push(s))
    calls.length = 0

    setConnected(false)
    setConnected(true)

    await waitFor(
      () =>
        calls.some(
          (c) =>
            c.payload.method === 'watchSubagent' &&
            (c.payload.input as { terminal?: string })?.terminal === 't2',
        ) &&
        pushed.some(
          (s) =>
            s.terminal === 'bridge:macb:t2' &&
            s.subagentDetails?.['term:t-child']?.childScreenText ===
              'remote tail',
        ),
      1_500,
      'reconnect replayed watchSubagent and emitted prefixed detail',
    )

    // Finding #5: sendToLiveMainWindows (used by ipc.ts for HERDR_INTERACTION_STATE) delivers to hidden non-destroyed main windows while skipping destroyed and HUD windows.
    const sent: Array<{ win: string; channel: string }> = []
    const mkWin = (name: string, destroyed: boolean) => ({
      isVisible: () => false,
      isDestroyed: () => destroyed,
      webContents: {
        isDestroyed: () => destroyed,
        send: (channel: string) => sent.push({ win: name, channel }),
      },
    })
    const hudWin = mkWin('hud', false)
    registerNotificationHudWindow(hudWin)
    expect(
      sendToLiveMainWindows(
        [mkWin('hidden', false), mkWin('dead', true), hudWin],
        'vela:herdr-interaction-state',
        { terminal: 't1' },
      ),
    ).toBe(1)
    expect(sent).toEqual([
      { win: 'hidden', channel: 'vela:herdr-interaction-state' },
    ])
  })
})
