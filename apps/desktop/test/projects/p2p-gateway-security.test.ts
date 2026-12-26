import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { GitWorktreeService } from '../../src/main/herdr/worktree-service.ts'
import {
  ProjectRuntime,
  type ProjectRuntimeHerdrHost,
} from '../../src/main/projects/runtime.ts'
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

async function createGatedRuntime(slugs: string[]) {
  const root = makeTempDir('vp-p2p-sec-')
  const home = join(root, 'h')
  let seq = 1
  let runGate: (() => Promise<void>) | null = null
  let sendGate: (() => Promise<void>) | null = null
  let failNextSend: Error | null = null
  const terminals = new Map<string, HerdrTerminal>()
  const sentMessages: Array<{ terminal: string; text: string }> = []
  let sendEnteredCount = 0
  const sendEnteredWaiters: Array<{ target: number; resolve: () => void }> = []
  const sentWaiters: Array<{ target: number; resolve: () => void }> = []
  const worktreeService = new GitWorktreeService({ home })

  const notifyWaiters = (
    waiters: Array<{ target: number; resolve: () => void }>,
    count: number,
  ): void => {
    for (let i = waiters.length - 1; i >= 0; i--) {
      if (count >= waiters[i]!.target) {
        const [entry] = waiters.splice(i, 1)
        entry!.resolve()
      }
    }
  }

  const buildSnapshot = (): HerdrSnapshot => ({
    connection: 'connected',
    socketPath: '/tmp/p2p-sec-hc.sock',
    version: '0.1.23',
    coreName: 'local',
    features: [],
    terminals: [...terminals.values()],
    machines: [],
    docs: {},
    templates: [],
    herdrAppAvailable: false,
    sessionTitles: {},
  })

  const host: ProjectRuntimeHerdrHost = {
    worktreeService,
    client: {
      getSnapshot: buildSnapshot,
      async run(input: HerdrRunInput): Promise<HerdrTerminal> {
        if (runGate) await runGate()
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
          pid: 7500 + seq,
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
        return updated
      },
      async send(terminal: string, text: string) {
        sendEnteredCount += 1
        notifyWaiters(sendEnteredWaiters, sendEnteredCount)
        if (sendGate) await sendGate()
        if (failNextSend) {
          const err = failNextSend
          failNextSend = null
          throw err
        }
        sentMessages.push({ terminal, text })
        notifyWaiters(sentWaiters, sentMessages.length)
        return { turn: 1, started: true, status: 'working' }
      },
      async rm(address: string) {
        terminals.delete(address)
      },
    },
    subscribeSnapshot: () => () => {},
  }

  const runtime = new ProjectRuntime({
    herdr: host,
    paths: { agentDir: join(root, 'a') },
    launchOptions: { home, env: {} },
    p2pOptions: { defaultAskTimeoutMs: 2_000, sendRetryDelaysMs: [10] },
    sleepPolicyOptions: { sweepIntervalMs: 0 },
    routinePollIntervalMs: 0,
  })
  cleanupFns.push(() => runtime.dispose())
  await runtime.start()
  for (const slug of slugs) {
    await runtime.createProject({ name: slug.toUpperCase(), slug })
  }

  return {
    runtime,
    sentMessages,
    getSendEnteredCount: () => sendEnteredCount,
    waitForSendEntered: (target: number) =>
      sendEnteredCount >= target
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            sendEnteredWaiters.push({ target, resolve })
          }),
    waitForSentCount: (target: number) =>
      sentMessages.length >= target
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            sentWaiters.push({ target, resolve })
          }),
    setRunGate: (g: (() => Promise<void>) | null) => {
      runGate = g
    },
    setSendGate: (g: (() => Promise<void>) | null) => {
      sendGate = g
    },
    setFailNextSend: (e: Error | null) => {
      failNextSend = e
    },
  }
}

afterEach(async () => {
  for (const fn of cleanupFns.splice(0).reverse()) await fn()
  for (const dir of scratchDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Cross-Project P2P Gateway security, multi-hop ask, and race regressions (Slice C3)', () => {
  test('resolveApproval does not leak Always allow grant on failed delivery, clears failed ask pending record, and aborts mid-wake p2pEnabled=false without sending', async () => {
    const { runtime, sentMessages, setFailNextSend, setRunGate } =
      await createGatedRuntime(['proj-a', 'proj-b', 'proj-c'])
    await runtime.launchMain('proj-a')
    await runtime.launchMain('proj-b')

    const failedAsk = runtime
      .sendP2PMessage({
        fromProjectSlug: 'proj-a',
        toProjectSlug: 'proj-b',
        mode: 'ask',
        correlationId: 'fail-deliv-1',
        body: 'Will fail delivery',
        timeoutMs: 5_000,
      })
      .then(
        () => null,
        (err) => err,
      )
    let pendingFail = await runtime.listPendingP2PApprovals('proj-a')
    const waitDeadline = Date.now() + 2_000
    while (pendingFail.length === 0 && Date.now() < waitDeadline) {
      await new Promise((r) => setTimeout(r, 10))
      pendingFail = await runtime.listPendingP2PApprovals('proj-a')
    }
    expect(pendingFail).toHaveLength(1)

    setFailNextSend(new Error('terminal_not_found: target exited'))
    await expect(
      runtime.resolveP2PApproval(pendingFail[0]!.id, 'always_allow'),
    ).rejects.toMatchObject({ code: 'delivery_failed' })
    expect(await failedAsk).toMatchObject({ code: 'delivery_failed' })

    expect(await runtime.listP2PGrants()).toEqual([])
    expect(await runtime.listPendingP2PApprovals('proj-a')).toEqual([])

    const pendingMidWake = await runtime.sendP2PMessage({
      fromProjectSlug: 'proj-a',
      toProjectSlug: 'proj-c',
      mode: 'notify',
      correlationId: 'mid-wake-disable',
      body: 'Should never be sent after disable',
    })
    expect(pendingMidWake.status).toBe('pending_approval')

    let releaseLaunch!: () => void
    const launchEntered = new Promise<void>((resolveEntered) => {
      setRunGate(async () => {
        resolveEntered()
        await new Promise<void>((r) => {
          releaseLaunch = r
        })
      })
    })
    const sentBefore = sentMessages.length
    const resolvePromise = runtime.resolveP2PApproval(
      pendingMidWake.approvalRequest!.id,
      'always_allow',
    )
    try {
      await launchEntered
      await runtime.updateProject('proj-c', { p2pEnabled: false })
    } finally {
      setRunGate(null)
      releaseLaunch?.()
    }

    await expect(resolvePromise).rejects.toMatchObject({
      code: 'p2p_disabled',
      statusCode: 403,
    })
    expect(sentMessages.length).toBe(sentBefore)
    expect(await runtime.listP2PGrants()).toEqual([])
    expect(await runtime.listPendingP2PApprovals('proj-c')).toEqual([])
  })

  test('multi-hop chained ask A -> B -> C shares correlationId cleanly, and concurrent fan-out cannot bypass hop <= 3 or cycle guard', async () => {
    const {
      runtime,
      sentMessages,
      getSendEnteredCount,
      waitForSendEntered,
      waitForSentCount,
      setSendGate,
    } = await createGatedRuntime([
      'proj-a',
      'proj-b',
      'proj-c',
      'proj-d',
      'proj-e',
    ])
    await runtime.store.grantP2PAlwaysAllow('proj-a', 'proj-b')
    await runtime.store.grantP2PAlwaysAllow('proj-a', 'proj-c')
    await runtime.store.grantP2PAlwaysAllow('proj-a', 'proj-d')
    await runtime.store.grantP2PAlwaysAllow('proj-a', 'proj-e')
    await runtime.store.grantP2PAlwaysAllow('proj-b', 'proj-c')
    for (const slug of ['proj-a', 'proj-b', 'proj-c', 'proj-d', 'proj-e']) {
      await runtime.launchMain(slug)
    }

    const askAB = runtime.sendP2PMessage({
      fromProjectSlug: 'proj-a',
      toProjectSlug: 'proj-b',
      mode: 'ask',
      correlationId: 'chain-ask-1',
      hop: 1,
      body: 'Ask B to check with C',
      timeoutMs: 5_000,
    })
    await waitForSentCount(1)

    const askBC = runtime.sendP2PMessage({
      fromProjectSlug: 'proj-b',
      toProjectSlug: 'proj-c',
      mode: 'ask',
      correlationId: 'chain-ask-1',
      hop: 2,
      body: 'Check status for A',
      timeoutMs: 5_000,
    })
    await waitForSentCount(2)

    await expect(
      runtime.replyP2PMessage({
        fromProjectSlug: 'proj-d',
        correlationId: 'chain-ask-1',
        body: 'Spoofed from D',
      }),
    ).rejects.toMatchObject({ code: 'unauthorized', statusCode: 403 })

    await runtime.replyP2PMessage({
      fromProjectSlug: 'proj-c',
      correlationId: 'chain-ask-1',
      body: 'C says green',
    })
    expect((await askBC).reply).toBe('C says green')

    await runtime.replyP2PMessage({
      fromProjectSlug: 'proj-b',
      correlationId: 'chain-ask-1',
      body: 'B relays: C says green',
    })
    expect((await askAB).reply).toBe('B relays: C says green')
    expect(sentMessages).toHaveLength(2)

    let releaseSend!: () => void
    const sendBlocked = new Promise<void>((r) => {
      releaseSend = r
    })
    setSendGate(() => sendBlocked)

    const inFlight: Array<Promise<unknown>> = []
    try {
      // Launch 3 true concurrent fan-out sends from a shared root so async fs
      // resolution order cannot cause order-dependent fromSlug/toSlug cycles,
      // while all 3 still hold in-flight hop reservations (hops 1..3).
      const beforeFanOut = getSendEnteredCount()
      const p1 = runtime.sendP2PMessage({
        fromProjectSlug: 'proj-a',
        toProjectSlug: 'proj-b',
        correlationId: 'race-hop',
        body: 'concurrent 1',
      })
      const p2 = runtime.sendP2PMessage({
        fromProjectSlug: 'proj-a',
        toProjectSlug: 'proj-c',
        correlationId: 'race-hop',
        body: 'concurrent 2',
      })
      const p3 = runtime.sendP2PMessage({
        fromProjectSlug: 'proj-a',
        toProjectSlug: 'proj-d',
        correlationId: 'race-hop',
        body: 'concurrent 3',
      })
      inFlight.push(p1, p2, p3)
      await waitForSendEntered(beforeFanOut + 3)

      // 4th send on the same correlationId MUST fail while hops 1..3 are still in-flight.
      await expect(
        runtime.sendP2PMessage({
          fromProjectSlug: 'proj-a',
          toProjectSlug: 'proj-e',
          correlationId: 'race-hop',
          body: 'concurrent 4 must fail',
        }),
      ).rejects.toMatchObject({ code: 'loop_detected', statusCode: 400 })

      // In-flight cycle check: wait deterministically until A -> B enters send()
      // (holding the reservation) before asserting B -> A rejects immediately.
      const beforeCycle = getSendEnteredCount()
      const c1 = runtime.sendP2PMessage({
        fromProjectSlug: 'proj-a',
        toProjectSlug: 'proj-b',
        correlationId: 'race-cycle',
        body: 'cycle 1',
      })
      inFlight.push(c1)
      await waitForSendEntered(beforeCycle + 1)

      await expect(
        runtime.sendP2PMessage({
          fromProjectSlug: 'proj-b',
          toProjectSlug: 'proj-a',
          correlationId: 'race-cycle',
          body: 'cycle bounce',
        }),
      ).rejects.toMatchObject({ code: 'loop_detected', statusCode: 400 })
    } finally {
      setSendGate(null)
      releaseSend()
      await Promise.allSettled(inFlight)
    }

    const settled = await Promise.all(inFlight)
    expect(settled).toHaveLength(4)
  })

  test('mid-delivery p2pEnabled=false and dispose() on granted ask reject cleanly with zero unhandled rejections', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason)
    }
    process.on('unhandledRejection', onUnhandled)
    try {
      const {
        runtime,
        getSendEnteredCount,
        waitForSendEntered,
        setSendGate,
        setRunGate,
      } = await createGatedRuntime(['proj-a', 'proj-b', 'proj-c'])
      await runtime.store.grantP2PAlwaysAllow('proj-a', 'proj-b')
      await runtime.store.grantP2PAlwaysAllow('proj-a', 'proj-c')
      await runtime.launchMain('proj-a')
      await runtime.launchMain('proj-b')

      let releaseSend!: () => void
      setSendGate(
        () =>
          new Promise<void>((r) => {
            releaseSend = r
          }),
      )
      const before = getSendEnteredCount()
      const askDisableErr = runtime
        .sendP2PMessage({
          fromProjectSlug: 'proj-a',
          toProjectSlug: 'proj-b',
          mode: 'ask',
          correlationId: 'mid-deliv-disable',
          body: 'In flight when B disables P2P',
          timeoutMs: 5_000,
        })
        .then(
          () => null,
          (err) => err,
        )
      try {
        await waitForSendEntered(before + 1)
        await runtime.updateProject('proj-b', { p2pEnabled: false })
        await new Promise((r) => setTimeout(r, 15))
      } finally {
        setSendGate(null)
        releaseSend?.()
      }
      expect(await askDisableErr).toMatchObject({
        code: 'p2p_disabled',
        statusCode: 403,
      })

      let releaseLaunch!: () => void
      const launchEntered = new Promise<void>((resolveEntered) => {
        setRunGate(async () => {
          resolveEntered()
          await new Promise<void>((r) => {
            releaseLaunch = r
          })
        })
      })
      const askDisposeErr = runtime
        .sendP2PMessage({
          fromProjectSlug: 'proj-a',
          toProjectSlug: 'proj-c',
          mode: 'ask',
          correlationId: 'mid-wake-dispose',
          body: 'In flight when runtime disposes',
          timeoutMs: 5_000,
        })
        .then(
          () => null,
          (err) => err,
        )
      let disposePromise: Promise<void> | null = null
      try {
        await launchEntered
        // Kick off dispose while `launchMain` is still blocked on `runGate`,
        // then release the gate so `opTail` drains cleanly.
        disposePromise = runtime.dispose()
        await new Promise((r) => setTimeout(r, 15))
      } finally {
        setRunGate(null)
        releaseLaunch?.()
      }
      await disposePromise
      expect(await askDisposeErr).toMatchObject({ code: 'disposed' })
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })
})
