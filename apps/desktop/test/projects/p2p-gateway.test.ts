import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { GitWorktreeService } from '../../src/main/herdr/worktree-service.ts'
import { ProjectP2PError } from '../../src/main/projects/p2p-gateway.ts'
import {
  ProjectRuntime,
  type ProjectRuntimeEvent,
  type ProjectRuntimeHerdrHost,
} from '../../src/main/projects/runtime.ts'
import type { ProjectSleepServiceAdapter } from '../../src/main/projects/sleep-policy.ts'
import type {
  HerdrRunInput,
  HerdrSnapshot,
  HerdrTerminal,
} from '../../src/shared/herdr.ts'

const scratchDirs: string[] = []
const cleanupFns: Array<() => Promise<void> | void> = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  scratchDirs.push(dir)
  return dir
}

function createP2PHerdrHarness(home: string) {
  let seq = 1
  const terminals = new Map<string, HerdrTerminal>()
  const sleeping = new Map<
    string,
    {
      agent: string
      sessionId: string
      sleptAtMs: number
      resting: boolean
      cwd?: string
    }
  >()
  const sentMessages: Array<{ terminal: string; text: string }> = []
  const snapshotListeners = new Set<(s: HerdrSnapshot) => void>()
  const worktreeService = new GitWorktreeService({ home })

  const buildSnapshot = (): HerdrSnapshot => ({
    connection: 'connected',
    socketPath: '/tmp/p2p-test-hc.sock',
    version: '0.1.23',
    coreName: 'local',
    features: [],
    terminals: [...terminals.values()],
    machines: [],
    docs: {},
    templates: [],
    herdrAppAvailable: false,
    sessionTitles: {},
    ...(sleeping.size > 0 ? { sleeping: Object.fromEntries(sleeping) } : {}),
  })

  const emitSnapshot = () => {
    const snap = buildSnapshot()
    for (const listener of snapshotListeners) listener(snap)
  }

  const sleepService: ProjectSleepServiceAdapter = {
    isSleeping: (addr) => sleeping.has(addr),
    async sleepTerminal(addr) {
      const term = terminals.get(addr)
      const state = {
        agent: 'claude',
        sessionId: `sess_${addr}`,
        sleptAtMs: Date.now(),
        resting: false,
        cwd: term?.cwd ?? home,
      }
      sleeping.set(addr, state)
      terminals.delete(addr)
      emitSnapshot()
      return { slept: true, state }
    },
    async wakeTerminal(addr) {
      const state = sleeping.get(addr)
      if (!state) return { woken: false, reason: 'not_sleeping' }
      sleeping.delete(addr)
      const nextAddr = `t_woke_${seq++}`
      const wokenTerm: HerdrTerminal = {
        address: nextAddr,
        machine: null,
        engine: 'claude',
        name: null,
        title: 'Woken Main',
        labels: { 'vela.session': `claude:id:${state.sessionId}` },
        argv: ['claude', '--resume', state.sessionId],
        cwd: state.cwd ?? home,
        state: 'live',
        created_ms: Date.now(),
        finished_ms: null,
        pid: 9000 + seq,
        parent: null,
        cols: 120,
        rows: 40,
        keep: true,
        reason: null,
        exit_code: null,
        signal: null,
        turn: 0,
        reported: false,
        status: { state: 'done' },
        status_ms: Date.now(),
        records: {},
        foreground: null,
        first_message: null,
        template: null,
        identity: '',
      }
      terminals.set(nextAddr, wokenTerm)
      emitSnapshot()
      return { woken: true, terminal: wokenTerm, address: nextAddr }
    },
    touchActivity() {},
  }

  const host: ProjectRuntimeHerdrHost = {
    worktreeService,
    sleepService,
    client: {
      getSnapshot: buildSnapshot,
      async run(input: HerdrRunInput): Promise<HerdrTerminal> {
        const address = `t${seq++}`
        const term: HerdrTerminal = {
          address,
          machine: input.on ?? null,
          engine: input.argv?.[0] ?? null,
          name: input.name ?? null,
          title: input.name ?? '',
          labels: { ...(input.labels ?? {}) },
          argv: [...(input.argv ?? [])],
          cwd: input.cwd ?? '',
          state: 'live',
          created_ms: Date.now(),
          finished_ms: null,
          pid: 7000 + seq,
          parent: null,
          cols: 120,
          rows: 40,
          keep: input.keep === true,
          reason: null,
          exit_code: null,
          signal: null,
          turn: 0,
          reported: false,
          status: { state: 'done' },
          status_ms: Date.now(),
          records: {},
          foreground: null,
          first_message: null,
          template: null,
          identity: '',
        }
        terminals.set(address, term)
        emitSnapshot()
        return term
      },
      async get(address: string) {
        const found = terminals.get(address)
        if (!found) throw new Error(`Terminal not found: ${address}`)
        return found
      },
      async label(address: string, labels: Record<string, string>) {
        const existing = terminals.get(address)
        if (!existing) throw new Error(`Terminal not found: ${address}`)
        const updated = {
          ...existing,
          labels: { ...existing.labels, ...labels },
        }
        terminals.set(address, updated)
        emitSnapshot()
        return updated
      },
      async send(terminal: string, text: string) {
        sentMessages.push({ terminal, text })
        return { turn: 1, started: true, status: 'working' }
      },
      async kill(address: string) {
        const existing = terminals.get(address)
        if (!existing) throw new Error(`Terminal not found: ${address}`)
        const finished: HerdrTerminal = {
          ...existing,
          state: 'finished',
          exit_code: 0,
        }
        terminals.set(address, finished)
        emitSnapshot()
        return finished
      },
      async rm(address: string) {
        terminals.delete(address)
        emitSnapshot()
      },
    },
    subscribeSnapshot(listener) {
      snapshotListeners.add(listener)
      return () => snapshotListeners.delete(listener)
    },
  }

  return {
    host,
    terminals,
    sleeping,
    sentMessages,
    sleepService,
    emitSnapshot,
  }
}

async function createRuntimeWithProjects(slugs: string[]) {
  const root = makeTempDir('vp-p2p-')
  const agentDir = join(root, 'agent')
  const home = join(root, 'home')
  const harness = createP2PHerdrHarness(home)
  const events: ProjectRuntimeEvent[] = []
  const runtime = new ProjectRuntime({
    herdr: harness.host,
    paths: { agentDir },
    launchOptions: { home, env: {} },
    p2pOptions: { defaultAskTimeoutMs: 2_000, sendRetryDelaysMs: [10] },
    sleepPolicyOptions: { sweepIntervalMs: 0 },
    routinePollIntervalMs: 0,
  })
  runtime.subscribe((event) => events.push(event))
  cleanupFns.push(async () => {
    await runtime.dispose()
  })
  await runtime.start()

  for (const slug of slugs) {
    await runtime.createProject({ name: slug.toUpperCase(), slug })
  }
  return { runtime, harness, events, agentDir }
}

async function waitForPendingApprovals(
  runtime: ProjectRuntime,
  slug: string,
  expectedCount = 1,
) {
  const deadline = Date.now() + 2_000
  let pending = await runtime.listPendingP2PApprovals(slug)
  while (pending.length < expectedCount && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 10))
    pending = await runtime.listPendingP2PApprovals(slug)
  }
  return pending
}

afterEach(async () => {
  for (const fn of cleanupFns.splice(0).reverse()) {
    await fn()
  }
  for (const dir of scratchDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Cross-Project P2P Gateway (Slice C3)', () => {
  test('3-button approval workflow: Allow once (1x only), Always allow (bilateral A<->B), Deny, and double-resolve guard', async () => {
    const { runtime, harness, events } = await createRuntimeWithProjects([
      'proj-a',
      'proj-b',
    ])
    const mainB = await runtime.launchMain('proj-b')
    const mainA = await runtime.launchMain('proj-a')

    // 1. Unauthorized A -> B notify suspends delivery & persists pending approval (0600).
    const first = await runtime.sendP2PMessage({
      fromProjectSlug: 'proj-a',
      toProjectSlug: 'proj-b',
      mode: 'notify',
      body: 'First ping for one-time approval',
    })
    expect(first.status).toBe('pending_approval')
    expect(first.approvalRequest?.status).toBe('pending')
    expect(harness.sentMessages).toHaveLength(0)

    const pendingFile = join(runtime.root.projectsRoot, 'p2p-pending.json')
    if (process.platform !== 'win32') {
      expect(statSync(pendingFile).mode & 0o777).toBe(0o600)
    }

    const pendingList = await runtime.listPendingP2PApprovals('proj-a')
    expect(pendingList).toHaveLength(1)
    expect(pendingList[0]!.id).toBe(first.approvalRequest!.id)

    // 2. Allow once delivers single message WITHOUT persisting a bilateral grant.
    const allowOnceRes = await runtime.resolveP2PApproval(
      first.approvalRequest!.id,
      'allow_once',
    )
    expect(allowOnceRes.approval.status).toBe('allowed_once')
    expect(allowOnceRes.grant).toBeUndefined()
    expect(allowOnceRes.delivery?.status).toBe('delivered')
    expect(allowOnceRes.delivery?.targetMainTerminalAddress).toBe(
      mainB.terminal.address,
    )
    expect(harness.sentMessages).toHaveLength(1)
    expect(harness.sentMessages[0]!.text).toContain(
      'First ping for one-time approval',
    )
    expect(await runtime.listP2PGrants()).toEqual([])

    // Double-resolve must fail loudly (409 approval_already_resolved).
    await expect(
      runtime.resolveP2PApproval(first.approvalRequest!.id, 'allow_once'),
    ).rejects.toMatchObject({
      code: 'approval_already_resolved',
      statusCode: 409,
    })

    // 3. Next A -> B message STILL blocks for approval because Allow once did not persist a grant.
    const second = await runtime.sendP2PMessage({
      fromProjectSlug: 'proj-a',
      toProjectSlug: 'proj-b',
      mode: 'notify',
      body: 'Second ping should require approval again',
    })
    expect(second.status).toBe('pending_approval')
    expect(harness.sentMessages).toHaveLength(1)

    // 4. Deny cleanly rejects without delivering.
    const denyRes = await runtime.resolveP2PApproval(
      second.approvalRequest!.id,
      'deny',
    )
    expect(denyRes.approval.status).toBe('denied')
    expect(denyRes.delivery?.status).toBe('denied')
    expect(harness.sentMessages).toHaveLength(1)

    // Simulate Coordinator closing the first P2P turn before approving the next serialized wake.
    await runtime.wakeScheduler.recordToolTurnClose(
      'proj-b',
      { role: 'coordinator' },
      { kind: 'no_reply_needed', reason: 'nothing_to_add' },
    )

    // 5. Third A -> B message resolved with Always allow persists canonical undirected grant
    //    so BOTH A -> B and B -> A deliver immediately without prompting.
    const third = await runtime.sendP2PMessage({
      fromProjectSlug: 'proj-a',
      toProjectSlug: 'proj-b',
      mode: 'notify',
      body: 'Establish permanent bilateral channel',
    })
    expect(third.status).toBe('pending_approval')
    const alwaysRes = await runtime.resolveP2PApproval(
      third.approvalRequest!.id,
      'always_allow',
    )
    expect(alwaysRes.approval.status).toBe('always_allowed')
    expect(alwaysRes.grant?.key).toBe('proj-a:proj-b')
    expect(alwaysRes.delivery?.status).toBe('delivered')
    expect(harness.sentMessages).toHaveLength(2)

    await runtime.wakeScheduler.recordToolTurnClose(
      'proj-b',
      { role: 'coordinator' },
      { kind: 'no_reply_needed', reason: 'nothing_to_add' },
    )

    // Immediate A -> B (no prompt)
    const directAB = await runtime.sendP2PMessage({
      fromProjectSlug: 'proj-a',
      toProjectSlug: 'proj-b',
      mode: 'notify',
      body: 'Direct A to B',
    })
    expect(directAB.status).toBe('delivered')
    expect(harness.sentMessages).toHaveLength(3)

    // Immediate reverse B -> A (no prompt — undirected bilateral grant!)
    const directBA = await runtime.sendP2PMessage({
      fromProjectSlug: 'proj-b',
      toProjectSlug: 'proj-a',
      mode: 'notify',
      body: 'Direct B to A',
    })
    expect(directBA.status).toBe('delivered')
    expect(directBA.targetMainTerminalAddress).toBe(mainA.terminal.address)
    expect(harness.sentMessages).toHaveLength(4)

    expect(events.some((e) => e.type === 'p2p_approval_requested')).toBe(true)
    expect(events.some((e) => e.type === 'p2p_approval_resolved')).toBe(true)
  })

  test('master switch enforcement & immediate revocation of grants and pending asks when p2pEnabled turns false', async () => {
    const { runtime, harness } = await createRuntimeWithProjects([
      'proj-a',
      'proj-b',
      'proj-c',
    ])
    await runtime.launchMain('proj-a')
    await runtime.launchMain('proj-b')
    await runtime.launchMain('proj-c')

    // Establish A <-> B Always allow
    const seed = await runtime.sendP2PMessage({
      fromProjectSlug: 'proj-a',
      toProjectSlug: 'proj-b',
      mode: 'notify',
      body: 'seed grant',
    })
    await runtime.resolveP2PApproval(seed.approvalRequest!.id, 'always_allow')
    expect(await runtime.listP2PGrants('proj-a')).toHaveLength(1)

    // Start an unauthorized pending ask from A -> C (blocks waiting for approval)
    const pendingAskPromise = runtime.sendP2PMessage({
      fromProjectSlug: 'proj-a',
      toProjectSlug: 'proj-c',
      mode: 'ask',
      body: 'Should unblock immediately when disabled',
      timeoutMs: 5_000,
    })
    // Wait deterministically for pending approval persistence
    expect(await waitForPendingApprovals(runtime, 'proj-a')).toHaveLength(1)

    // Turn off p2pEnabled on proj-a -> IMMEDIATELY revokes A<->B grant + rejects pending A->C ask!
    await runtime.updateProject('proj-a', { p2pEnabled: false })
    await expect(pendingAskPromise).rejects.toMatchObject({
      code: 'p2p_disabled',
      statusCode: 403,
    })
    expect(await runtime.listP2PGrants('proj-a')).toEqual([])
    expect(await runtime.listPendingP2PApprovals('proj-a')).toEqual([])

    // Sending from OR to proj-a fails loudly while disabled
    await expect(
      runtime.sendP2PMessage({
        fromProjectSlug: 'proj-a',
        toProjectSlug: 'proj-b',
        body: 'blocked sender',
      }),
    ).rejects.toMatchObject({ code: 'p2p_disabled', statusCode: 403 })
    await expect(
      runtime.sendP2PMessage({
        fromProjectSlug: 'proj-b',
        toProjectSlug: 'proj-a',
        body: 'blocked target',
      }),
    ).rejects.toMatchObject({ code: 'p2p_disabled', statusCode: 403 })

    // Re-enabling p2pEnabled does NOT resurrect revoked grants; next message prompts again.
    await runtime.updateProject('proj-a', { p2pEnabled: true })
    const sentBefore = harness.sentMessages.length
    const afterReenable = await runtime.sendP2PMessage({
      fromProjectSlug: 'proj-a',
      toProjectSlug: 'proj-b',
      body: 'requires fresh approval',
    })
    expect(afterReenable.status).toBe('pending_approval')
    expect(harness.sentMessages.length).toBe(sentBefore)
  })

  test('ask synchronous request/reply, early reply rejection, third-party reply spoofing rejection, deny unblock, and timeout', async () => {
    const { runtime, harness } = await createRuntimeWithProjects([
      'proj-a',
      'proj-b',
      'proj-c',
    ])
    await runtime.launchMain('proj-a')
    await runtime.launchMain('proj-b')

    // 1. Unauthorized ask -> reply BEFORE approval rejected; deny immediately unblocks caller!
    const deniedAsk = runtime.sendP2PMessage({
      fromProjectSlug: 'proj-a',
      toProjectSlug: 'proj-b',
      mode: 'ask',
      correlationId: 'corr-deny-1',
      body: 'Need approval first',
      timeoutMs: 5_000,
    })
    const pendingBeforeDeny = await waitForPendingApprovals(runtime, 'proj-a')
    expect(pendingBeforeDeny).toHaveLength(1)

    await expect(
      runtime.replyP2PMessage({
        fromProjectSlug: 'proj-b',
        correlationId: 'corr-deny-1',
        body: 'Sneaky pre-approval reply',
      }),
    ).rejects.toMatchObject({ code: 'unauthorized', statusCode: 403 })

    await runtime.resolveP2PApproval(pendingBeforeDeny[0]!.id, 'deny')
    await expect(deniedAsk).rejects.toMatchObject({
      code: 'denied',
      statusCode: 403,
    })

    // 2. Unauthorized ask -> Allow once delivers -> third-party C reply rejected -> B reply resolves ask!
    const okAsk = runtime.sendP2PMessage({
      fromProjectSlug: 'proj-a',
      toProjectSlug: 'proj-b',
      mode: 'ask',
      correlationId: 'corr-ask-ok',
      body: 'What is the API schema version?',
      timeoutMs: 5_000,
    })
    const pendingOk = await waitForPendingApprovals(runtime, 'proj-a')
    expect(pendingOk).toHaveLength(1)

    await runtime.resolveP2PApproval(pendingOk[0]!.id, 'allow_once')
    expect(
      harness.sentMessages.some((m) => m.text.includes('corr-ask-ok')),
    ).toBe(true)

    // Spoofed reply from proj-c MUST fail loudly without resolving proj-a's ask
    await expect(
      runtime.replyP2PMessage({
        fromProjectSlug: 'proj-c',
        correlationId: 'corr-ask-ok',
        body: 'Spoofed answer',
      }),
    ).rejects.toMatchObject({ code: 'unauthorized', statusCode: 403 })

    // Authentic reply from proj-b resolves proj-a's ask
    const replyReceipt = await runtime.replyP2PMessage({
      fromProjectSlug: 'proj-b',
      correlationId: 'corr-ask-ok',
      body: 'Schema v2.4 is live',
      fromThreadId: 'main_b',
    })
    expect(replyReceipt.matchedPendingAsk).toBe(true)

    const askResult = await okAsk
    expect(askResult.status).toBe('replied')
    expect(askResult.reply).toBe('Schema v2.4 is live')
    expect(askResult.repliedByThreadId).toBe('main_b')

    // 3. Ask timeout fails loudly and expires cleanly
    await runtime.store.grantP2PAlwaysAllow('proj-a', 'proj-b')
    await expect(
      runtime.sendP2PMessage({
        fromProjectSlug: 'proj-a',
        toProjectSlug: 'proj-b',
        mode: 'ask',
        correlationId: 'corr-timeout',
        body: 'Nobody will reply',
        timeoutMs: 60,
      }),
    ).rejects.toMatchObject({ code: 'ask_timeout', statusCode: 504 })
  })

  test('auto-wakes sleeping target Main and cold-starts unlaunched/0-PTY target Main on delivery', async () => {
    const { runtime, harness } = await createRuntimeWithProjects([
      'proj-a',
      'proj-cold',
      'proj-sleep',
    ])
    await runtime.store.grantP2PAlwaysAllow('proj-a', 'proj-cold')
    await runtime.store.grantP2PAlwaysAllow('proj-a', 'proj-sleep')

    // 1. Cold-start: proj-cold has NEVER launched a Main (mainTerminalAddress === null)
    const coldBefore = await runtime.getProject('proj-cold')
    expect(coldBefore?.mainTerminalAddress).toBeNull()

    const coldReceipt = await runtime.sendP2PMessage({
      fromProjectSlug: 'proj-a',
      toProjectSlug: 'proj-cold',
      mode: 'notify',
      body: 'Wake up cold project',
    })
    expect(coldReceipt.status).toBe('delivered')
    expect(coldReceipt.launchedTargetMain).toBe(true)
    expect(coldReceipt.targetMainTerminalAddress).toBeTruthy()
    const coldAfter = await runtime.getProject('proj-cold')
    expect(coldAfter?.mainTerminalAddress).toBe(
      coldReceipt.targetMainTerminalAddress,
    )
    expect(
      harness.sentMessages.some(
        (m) =>
          m.terminal === coldReceipt.targetMainTerminalAddress &&
          m.text.includes('Wake up cold project'),
      ),
    ).toBe(true)

    // 2. Sleeping Main: launch proj-sleep Main, put it to sleep (0-PTY in sleepService), then deliver!
    const launchedSleep = await runtime.launchMain('proj-sleep')
    const oldAddr = launchedSleep.terminal.address
    await harness.sleepService.sleepTerminal(oldAddr, { manual: true })
    expect(harness.sleepService.isSleeping(oldAddr)).toBe(true)
    expect(harness.terminals.has(oldAddr)).toBe(false)

    const wakeReceipt = await runtime.sendP2PMessage({
      fromProjectSlug: 'proj-a',
      toProjectSlug: 'proj-sleep',
      mode: 'notify',
      body: 'Wake sleeping main',
    })
    expect(wakeReceipt.status).toBe('delivered')
    expect(wakeReceipt.wokeTargetMain).toBe(true)
    expect(wakeReceipt.launchedTargetMain).toBe(false)
    expect(wakeReceipt.targetMainTerminalAddress).not.toBe(oldAddr)
    expect(
      harness.sentMessages.some(
        (m) =>
          m.terminal === wakeReceipt.targetMainTerminalAddress &&
          m.text.includes('Wake sleeping main'),
      ),
    ).toBe(true)
  })

  test('strict anti-loop guard: enforces hop <= 3 and correlationId cycle detection', async () => {
    const { runtime } = await createRuntimeWithProjects([
      'proj-a',
      'proj-b',
      'proj-c',
      'proj-d',
      'proj-e',
    ])
    await runtime.store.grantP2PAlwaysAllow('proj-a', 'proj-b')
    await runtime.store.grantP2PAlwaysAllow('proj-b', 'proj-c')
    await runtime.store.grantP2PAlwaysAllow('proj-c', 'proj-d')
    await runtime.store.grantP2PAlwaysAllow('proj-d', 'proj-e')

    // Explicit hop > 3 rejected immediately
    await expect(
      runtime.sendP2PMessage({
        fromProjectSlug: 'proj-a',
        toProjectSlug: 'proj-b',
        body: 'Too deep',
        hop: 4,
      }),
    ).rejects.toBeInstanceOf(ProjectP2PError)
    await expect(
      runtime.sendP2PMessage({
        fromProjectSlug: 'proj-a',
        toProjectSlug: 'proj-b',
        body: 'Too deep',
        hop: 4,
      }),
    ).rejects.toMatchObject({ code: 'loop_detected', statusCode: 400 })

    // Chained 3 hops succeed: A -> B (1), B -> C (2), C -> D (3)
    const h1 = await runtime.sendP2PMessage({
      fromProjectSlug: 'proj-a',
      toProjectSlug: 'proj-b',
      correlationId: 'chain-1',
      hop: 1,
      body: 'hop 1',
    })
    expect(h1.hop).toBe(1)

    const h2 = await runtime.sendP2PMessage({
      fromProjectSlug: 'proj-b',
      toProjectSlug: 'proj-c',
      correlationId: 'chain-1',
      hop: 2,
      body: 'hop 2',
    })
    expect(h2.hop).toBe(2)

    const h3 = await runtime.sendP2PMessage({
      fromProjectSlug: 'proj-c',
      toProjectSlug: 'proj-d',
      correlationId: 'chain-1',
      hop: 3,
      body: 'hop 3',
    })
    expect(h3.hop).toBe(3)

    // 4th hop on the same correlationId MUST fail even when caller omits explicit `hop`!
    await expect(
      runtime.sendP2PMessage({
        fromProjectSlug: 'proj-d',
        toProjectSlug: 'proj-e',
        correlationId: 'chain-1',
        body: 'hop 4 must fail',
      }),
    ).rejects.toMatchObject({ code: 'loop_detected', statusCode: 400 })

    // Cycle detection: A -> B followed by B -> A on same correlationId fails loudly!
    await runtime.sendP2PMessage({
      fromProjectSlug: 'proj-a',
      toProjectSlug: 'proj-b',
      correlationId: 'cycle-1',
      hop: 1,
      body: 'start cycle',
    })
    await expect(
      runtime.sendP2PMessage({
        fromProjectSlug: 'proj-b',
        toProjectSlug: 'proj-a',
        correlationId: 'cycle-1',
        hop: 2,
        body: 'bounce back to A',
      }),
    ).rejects.toMatchObject({ code: 'loop_detected', statusCode: 400 })
  })

  test('registers pending ask waiter before persisting approval or emitting p2p_approval_requested', async () => {
    const { runtime } = await createRuntimeWithProjects(['proj-a', 'proj-b'])
    await runtime.launchMain('proj-a')
    await runtime.launchMain('proj-b')

    let earlyReplyPromise: Promise<unknown> | null = null
    let denyPromise: Promise<unknown> | null = null
    const unsubscribe = runtime.subscribe((event) => {
      if (
        event.type === 'p2p_approval_requested' &&
        event.request.correlationId === 'corr-sync-event'
      ) {
        // Synchronously probe reply + deny the instant the approval event fires.
        // If createAskWaiter ran after insertPendingP2PApproval / onEvent, reply
        // throws ask_not_found and deny misses the waiter (causing ask_timeout).
        earlyReplyPromise = runtime.replyP2PMessage({
          fromProjectSlug: 'proj-b',
          correlationId: 'corr-sync-event',
          body: 'Too-early reply from event listener',
        })
        earlyReplyPromise.catch(() => {})
        denyPromise = runtime.resolveP2PApproval(event.request.id, 'deny')
        denyPromise.catch(() => {})
      }
    })

    try {
      await expect(
        runtime.sendP2PMessage({
          fromProjectSlug: 'proj-a',
          toProjectSlug: 'proj-b',
          mode: 'ask',
          correlationId: 'corr-sync-event',
          body: 'Need synchronous waiter registration',
          timeoutMs: 1_000,
        }),
      ).rejects.toMatchObject({ code: 'denied', statusCode: 403 })

      expect(earlyReplyPromise).not.toBeNull()
      await expect(earlyReplyPromise!).rejects.toMatchObject({
        code: 'unauthorized',
        statusCode: 403,
      })
      expect(denyPromise).not.toBeNull()
      await denyPromise!

      // Duplicate correlationId on an ungranted ask must fail without leaving an
      // extra pending approval row on disk.
      const firstAsk = runtime.sendP2PMessage({
        fromProjectSlug: 'proj-a',
        toProjectSlug: 'proj-b',
        mode: 'ask',
        correlationId: 'corr-dup-ask',
        body: 'First ask',
        timeoutMs: 5_000,
      })
      const pending = await waitForPendingApprovals(runtime, 'proj-a')
      expect(pending).toHaveLength(1)

      await expect(
        runtime.sendP2PMessage({
          fromProjectSlug: 'proj-a',
          toProjectSlug: 'proj-b',
          mode: 'ask',
          correlationId: 'corr-dup-ask',
          body: 'Duplicate ask',
          timeoutMs: 5_000,
        }),
      ).rejects.toMatchObject({ code: 'invalid_request', statusCode: 400 })
      expect(await runtime.listPendingP2PApprovals('proj-a')).toHaveLength(1)

      await runtime.resolveP2PApproval(pending[0]!.id, 'deny')
      await expect(firstAsk).rejects.toMatchObject({
        code: 'denied',
        statusCode: 403,
      })

      // Immediate allow_once + in-delivery reply from p2p_approval_requested must
      // preserve approval status ('allowed_once') and never overwrite it to 'revoked'.
      let approveResultPromise: ReturnType<
        typeof runtime.resolveP2PApproval
      > | null = null
      const unsubApprove = runtime.subscribe((event) => {
        if (
          event.type === 'p2p_approval_requested' &&
          event.request.correlationId === 'corr-fast-approve'
        ) {
          approveResultPromise = runtime.resolveP2PApproval(
            event.request.id,
            'allow_once',
          )
        }
      })
      try {
        const fastAsk = runtime.sendP2PMessage({
          fromProjectSlug: 'proj-a',
          toProjectSlug: 'proj-b',
          mode: 'ask',
          correlationId: 'corr-fast-approve',
          body: 'Approve immediately',
          timeoutMs: 2_000,
        })
        const deadline = Date.now() + 2_000
        while (!approveResultPromise && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 5))
        }
        expect(approveResultPromise).not.toBeNull()
        const resolved = await approveResultPromise!
        expect(resolved.approval.status).toBe('allowed_once')
        await runtime.replyP2PMessage({
          fromProjectSlug: 'proj-b',
          correlationId: 'corr-fast-approve',
          body: 'Fast reply',
        })
        const fastResult = await fastAsk
        expect(fastResult.status).toBe('replied')
        expect(fastResult.reply).toBe('Fast reply')
      } finally {
        unsubApprove()
      }
    } finally {
      unsubscribe()
    }
  })

  test('does not overwrite an in-flight resolveApproval record to revoked when target replies before insert finishes', async () => {
    const root = makeTempDir('vp-p2p-mid-insert-')
    const agentDir = join(root, 'agent')
    const home = join(root, 'home')
    const harness = createP2PHerdrHarness(home)
    let onSendHook: ((text: string) => Promise<void>) | null = null
    const origSend = harness.host.client.send
    if (!origSend) throw new Error('Expected test harness client.send')
    harness.host.client.send = async (terminal, text) => {
      const res = await origSend(terminal, text)
      if (onSendHook) await onSendHook(text)
      return res
    }
    const runtime = new ProjectRuntime({
      herdr: harness.host,
      paths: { agentDir },
      launchOptions: { home, env: {} },
      p2pOptions: { defaultAskTimeoutMs: 2_000, sendRetryDelaysMs: [10] },
      sleepPolicyOptions: { sweepIntervalMs: 0 },
      routinePollIntervalMs: 0,
    })
    cleanupFns.push(async () => {
      await runtime.dispose()
    })
    await runtime.start()
    await runtime.createProject({ name: 'A', slug: 'proj-a' })
    await runtime.createProject({ name: 'B', slug: 'proj-b' })
    await runtime.launchMain('proj-a')
    await runtime.launchMain('proj-b')

    // Reply synchronously inside herdrClient.send (after onSendDispatch sets
    // waiter.approved=true, BEFORE resolveApproval persists status='allowed_once').
    onSendHook = async (text) => {
      if (text.includes('corr-mid-reply')) {
        await runtime.replyP2PMessage({
          fromProjectSlug: 'proj-b',
          correlationId: 'corr-mid-reply',
          body: 'Instant reply mid-delivery',
        })
      }
    }

    const askPromise = runtime.sendP2PMessage({
      fromProjectSlug: 'proj-a',
      toProjectSlug: 'proj-b',
      mode: 'ask',
      correlationId: 'corr-mid-reply',
      body: 'Reply during delivery',
      timeoutMs: 2_000,
    })
    const pending = await waitForPendingApprovals(runtime, 'proj-a')
    expect(pending).toHaveLength(1)

    const resolved = await runtime.resolveP2PApproval(
      pending[0]!.id,
      'allow_once',
    )
    expect(resolved.approval.status).toBe('allowed_once')
    const askResult = await askPromise
    expect(askResult.status).toBe('replied')
    expect(askResult.reply).toBe('Instant reply mid-delivery')
  })
})
