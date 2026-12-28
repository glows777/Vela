import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHerdrRuntime } from '../../src/main/herdr/runtime.ts'
import { createDesktopProjectsWiring } from '../../src/main/projects/desktop-wiring.ts'
import { physicalPath } from '../../src/main/projects/paths.ts'
import {
  ProjectRuntime,
  type ProjectRuntimeEvent,
  type ProjectRuntimeHerdrHost,
} from '../../src/main/projects/runtime.ts'
import type { Message } from '../../src/shared/bridge-messages.ts'
import {
  formatProjectUpdatesTrailer,
  normalizeUserTurnDisplay,
  stripProjectUpdatesTrailer,
} from '../../src/shared/display-projection/plain-preview.ts'
import type {
  HerdrRunInput,
  HerdrSnapshot,
  HerdrTerminal,
  HerdrTranscriptState,
} from '../../src/shared/herdr.ts'
import { formatUiTurnPrompt } from '../../src/shared/intelligent-ui/ui-turn-contract.ts'
import {
  PROJECT_LABEL_KEY,
  PROJECT_ROLE_LABEL_KEY,
  PROJECT_THREAD_LABEL_KEY,
} from '../../src/shared/projects.ts'
import {
  FakeHerdrCore,
  makeTerminalRecord,
  waitFor,
} from '../herdr-fake-core.ts'

const scratchDirs: string[] = []
const cleanupCallbacks: Array<() => Promise<void> | void> = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  scratchDirs.push(dir)
  return dir
}

function initGitRepo(name = 'sw-repo'): string {
  const dir = makeTempDir(`vela-${name}-`)
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], {
    cwd: dir,
  })
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir })
  writeFileSync(join(dir, 'README.md'), '# selective wake test\n')
  execFileSync('git', ['add', 'README.md'], { cwd: dir })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir })
  return physicalPath(dir)
}

function createFakeHost(home: string) {
  let seq = 1
  const terminals = new Map<string, HerdrTerminal>()
  const snapshotListeners = new Set<(s: HerdrSnapshot) => void>()
  const transcripts = new Map<string, HerdrTranscriptState<Message>>()
  const sentMessages: Array<{ terminal: string; text: string }> = []
  const worktreeService = new (
    require('../../src/main/herdr/worktree-service.ts')
      .GitWorktreeService as typeof import('../../src/main/herdr/worktree-service.ts').GitWorktreeService
  )({ home })

  const buildSnapshot = (): HerdrSnapshot => ({
    connection: 'connected',
    socketPath: '/tmp/isolated-sw-hc.sock',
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

  const emitSnapshot = () => {
    const snap = buildSnapshot()
    for (const listener of snapshotListeners) listener(snap)
  }

  const host: ProjectRuntimeHerdrHost = {
    worktreeService,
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
          pid: 6100 + seq,
          parent: null,
          cols: 120,
          rows: 40,
          keep: input.keep === true,
          reason: null,
          exit_code: null,
          signal: null,
          turn: 0,
          reported: false,
          status: { state: 'working' },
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
        if (!found) throw new Error(`Missing terminal: ${address}`)
        return found
      },
      async label(address: string, labels: Record<string, string>) {
        const found = terminals.get(address)
        if (!found) throw new Error(`Missing terminal: ${address}`)
        const updated = { ...found, labels: { ...found.labels, ...labels } }
        terminals.set(address, updated)
        emitSnapshot()
        return updated
      },
      async send(terminal: string, text: string) {
        sentMessages.push({ terminal, text })
        return { turn: 1, started: true, status: 'working' }
      },
      async rm(address: string) {
        terminals.delete(address)
      },
    },
    transcriptService: {
      async getTranscript(address: string) {
        return (
          transcripts.get(address) ?? {
            terminal: address,
            binding: { kind: 'unbound', engine: 'claude', reason: 'none' },
            messages: [],
            hasEarlier: false,
            totalLines: 0,
          }
        )
      },
      onUpdate() {
        return () => {}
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
    transcripts,
    sentMessages,
    emitSnapshot,
    updateTerminal(address: string, patch: Partial<HerdrTerminal>) {
      const existing = terminals.get(address)
      if (!existing) throw new Error(`Missing terminal ${address}`)
      terminals.set(address, { ...existing, ...patch })
      emitSnapshot()
    },
    dispose() {
      worktreeService.dispose()
      snapshotListeners.clear()
    },
  }
}

afterEach(async () => {
  while (cleanupCallbacks.length > 0) {
    await cleanupCallbacks.pop()!()
  }
  while (scratchDirs.length > 0) {
    rmSync(scratchDirs.pop()!, { recursive: true, force: true })
  }
})

describe('Projects v2 selective Main wake policy (Epic #1300 Slice 1)', () => {
  test('decouples human notifications from Main wakes, silences multi-turn threads, wakes on waiting_human/error, and enforces one-shot spawn/steer notifyMain', async () => {
    const agentDir = makeTempDir('vp-sw-agent-')
    const fakeHome = makeTempDir('vp-sw-home-')
    const repo = initGitRepo('sw-basic')
    const fake = createFakeHost(fakeHome)
    cleanupCallbacks.push(() => fake.dispose())

    const runtime = new ProjectRuntime({
      herdr: fake.host,
      paths: { agentDir, env: {} },
      launchOptions: { home: fakeHome, env: {} },
      wakeBatchWindowMs: 25,
      notificationOptions: { coalesceWindowMs: 15 },
      routinePollIntervalMs: 0,
      sleepPolicyOptions: { sweepIntervalMs: 0 },
    })
    cleanupCallbacks.push(() => runtime.dispose())
    const events: ProjectRuntimeEvent[] = []
    runtime.subscribe((ev) => events.push(ev))
    await runtime.start()

    const proj = await runtime.createProject({
      name: 'Selective Wake Basic',
      repos: [{ id: 'r1', path: repo, machine: null, defaultBranch: 'main' }],
    })
    const main = await runtime.launchMain(proj.slug)

    // 1. Default silent thread: multi-turn chat -> ALWAYS notifies human, 0 Main wakes, deduped pendingMainUpdates
    const silent = await runtime.spawnThread(proj.slug, {
      title: 'Interactive Feature',
      origin: 'manual',
    })
    expect(silent.thread.origin).toBe('manual')
    expect(silent.thread.notifyMainOnComplete).toBe(false)

    for (let turn = 1; turn <= 3; turn++) {
      fake.updateTerminal(silent.terminal.address, {
        status: { state: 'working' },
        turn,
      })
      await runtime.reconcileNow()
      fake.updateTerminal(silent.terminal.address, {
        status: { state: 'done', msg: `Turn ${turn} summary` },
        turn,
      })
      await runtime.reconcileNow()
    }
    await runtime.flushPendingWakes(proj.slug)
    await Bun.sleep(40)

    expect(fake.sentMessages).toHaveLength(0)
    const pendingAfterSilent = runtime.listPendingMainUpdates(proj.slug)
    expect(pendingAfterSilent).toHaveLength(1)
    expect(pendingAfterSilent[0]!.threadId).toBe(silent.thread.id)
    expect(pendingAfterSilent[0]!.summary).toBe('Turn 3 summary')
    expect(pendingAfterSilent[0]!.seq).toBeGreaterThanOrEqual(3)
    expect(
      events.some(
        (e) =>
          e.type === 'project_notification' &&
          e.notification.items.some((i) => i.threadId === silent.thread.id),
      ),
    ).toBe(true)
    expect(
      events.some(
        (e) =>
          e.type === 'pending_main_updates_changed' &&
          e.projectSlug === proj.slug,
      ),
    ).toBe(true)

    // 2. waiting_human on a silent thread STILL notifies human AND wakes Main immediately!
    fake.updateTerminal(silent.terminal.address, {
      status: { state: 'blocked', msg: 'Approve git push?' },
      turn: 4,
    })
    await runtime.reconcileNow()
    await runtime.flushPendingWakes(proj.slug)
    expect(fake.sentMessages).toHaveLength(1)
    expect(fake.sentMessages[0]!.terminal).toBe(main.terminal.address)
    expect(fake.sentMessages[0]!.text).toContain(
      `[[thread:${silent.thread.id}]]`,
    )
    expect(fake.sentMessages[0]!.text).toContain('waiting for human input')
    expect(runtime.listPendingMainUpdates(proj.slug)).toHaveLength(0)

    // 3. One-shot spawn with notifyMain: true -> wakes Main ONCE on first completion,
    //    clears notifyMainOnComplete: false, follow-up turn is silent, steer --notify-main re-arms ONCE!
    const armed = await runtime.spawnThread(proj.slug, {
      title: 'One-Shot Task',
      origin: 'main_spawn',
      notifyMain: true,
    })
    expect(armed.thread.origin).toBe('main_spawn')
    expect(armed.thread.notifyMainOnComplete).toBe(true)

    fake.updateTerminal(armed.terminal.address, {
      status: { state: 'done', msg: 'Initial deliverable ready' },
      turn: 1,
    })
    await runtime.reconcileNow()
    await runtime.flushPendingWakes(proj.slug)
    expect(fake.sentMessages).toHaveLength(2)
    expect(fake.sentMessages[1]!.text).toContain(
      `[[thread:${armed.thread.id}]]`,
    )
    expect(fake.sentMessages[1]!.text).toContain('[Project Thread Update]')
    const afterFirst = (await runtime.listThreads(proj.slug)).find(
      (t) => t.id === armed.thread.id,
    )!
    expect(afterFirst.notifyMainOnComplete).toBe(false)

    // Follow-up user turn -> 0 Main wakes
    fake.updateTerminal(armed.terminal.address, {
      status: { state: 'working' },
      turn: 2,
    })
    await runtime.reconcileNow()
    fake.updateTerminal(armed.terminal.address, {
      status: { state: 'done', msg: 'Follow-up tweak' },
      turn: 2,
    })
    await runtime.reconcileNow()
    await runtime.flushPendingWakes(proj.slug)
    expect(fake.sentMessages).toHaveLength(2)

    // Steer with notifyMain: true re-arms ONE-SHOT wake
    await runtime.steerThread(proj.slug, armed.thread.id, {
      text: 'Verify edge cases and report',
      notifyMain: true,
    })
    const rearmed = (await runtime.listThreads(proj.slug)).find(
      (t) => t.id === armed.thread.id,
    )!
    expect(rearmed.notifyMainOnComplete).toBe(true)

    fake.updateTerminal(armed.terminal.address, {
      status: { state: 'working' },
      turn: 3,
    })
    await runtime.reconcileNow()
    fake.updateTerminal(armed.terminal.address, {
      status: { state: 'done', msg: 'Edge cases verified' },
      turn: 3,
    })
    await runtime.reconcileNow()
    await runtime.flushPendingWakes(proj.slug)
    expect(fake.sentMessages).toHaveLength(4) // idx 2 = steer send, idx 3 = Main wake
    expect(fake.sentMessages[3]!.terminal).toBe(main.terminal.address)
    expect(fake.sentMessages[3]!.text).toContain('Edge cases verified')
    const disarmedAgain = (await runtime.listThreads(proj.slug)).find(
      (t) => t.id === armed.thread.id,
    )!
    expect(disarmedAgain.notifyMainOnComplete).toBe(false)

    // Main resolving a silent completed thread (`skipPendingUpdate: true`) MUST clear its stale pendingMainUpdates entry!
    fake.updateTerminal(silent.terminal.address, {
      status: { state: 'working' },
      turn: 3,
    })
    await runtime.reconcileNow()
    fake.updateTerminal(silent.terminal.address, {
      status: { state: 'done', msg: 'Silent turn ready before Main resolve' },
      turn: 4,
    })
    await runtime.reconcileNow()
    expect(
      runtime.listPendingMainUpdates(proj.slug).map((u) => u.threadId),
    ).toContain(silent.thread.id)
    await runtime.resolveThread(proj.slug, silent.thread.id, {
      skipPendingUpdate: true,
    })
    expect(
      runtime.listPendingMainUpdates(proj.slug).map((u) => u.threadId),
    ).not.toContain(silent.thread.id)

    // Fast steered completion DURING `send` MUST still wake Main and NEVER leave stale notifyMainOnComplete: true!
    fake.updateTerminal(armed.terminal.address, {
      status: { state: 'working' },
      turn: 3,
    })
    await runtime.reconcileNow()
    const origSend = fake.host.client.send!
    const wakesBeforeFastSteer = fake.sentMessages.filter(
      (m) => m.terminal === main.terminal.address,
    ).length
    fake.host.client.send = async (addr, text, opts) => {
      const res = await origSend(addr, text, opts)
      if (addr === armed.terminal.address) {
        fake.updateTerminal(armed.terminal.address, {
          status: { state: 'done', msg: 'Fast steered finish mid-send' },
          turn: 4,
        })
        await runtime.reconcileNow()
      }
      return res
    }
    try {
      await runtime.steerThread(proj.slug, armed.thread.id, {
        text: 'Fast mid-send check',
        notifyMain: true,
      })
    } finally {
      fake.host.client.send = origSend
    }
    await runtime.flushPendingWakes(proj.slug)
    const mainWakesAfterFastSteer = fake.sentMessages.filter(
      (m) => m.terminal === main.terminal.address,
    )
    expect(mainWakesAfterFastSteer).toHaveLength(wakesBeforeFastSteer + 1)
    expect(mainWakesAfterFastSteer.at(-1)!.text).toContain(
      'Fast steered finish mid-send',
    )
    expect(
      (await runtime.listThreads(proj.slug)).find(
        (t) => t.id === armed.thread.id,
      )?.notifyMainOnComplete,
    ).toBe(false)

    // Failed steer MUST roll back notifyMainOnComplete to its prior value (`false`)!
    fake.host.client.send = async () => {
      throw new Error('Synthetic PTY send failure')
    }
    try {
      await expect(
        runtime.steerThread(proj.slug, armed.thread.id, {
          text: 'Should fail and rollback',
          notifyMain: true,
        }),
      ).rejects.toThrow('Synthetic PTY send failure')
    } finally {
      fake.host.client.send = origSend
    }
    expect(
      (await runtime.listThreads(proj.slug)).find(
        (t) => t.id === armed.thread.id,
      )?.notifyMainOnComplete,
    ).toBe(false)
  })

  test('propose Batch Barrier wakes Main ONCE for 3 siblings, handles waiting_human mid-batch, failure mid-batch, partial start, resolveThread, and restart catch-up', async () => {
    const agentDir = makeTempDir('vp-sw-batch-agent-')
    const fakeHome = makeTempDir('vp-sw-batch-home-')
    const repo = initGitRepo('sw-batch')
    const fake = createFakeHost(fakeHome)
    cleanupCallbacks.push(() => fake.dispose())

    const runtime = new ProjectRuntime({
      herdr: fake.host,
      paths: { agentDir, env: {} },
      launchOptions: { home: fakeHome, env: {} },
      wakeBatchWindowMs: 25,
      notificationOptions: { coalesceWindowMs: 15 },
      routinePollIntervalMs: 0,
      sleepPolicyOptions: { sweepIntervalMs: 0 },
    })
    cleanupCallbacks.push(() => runtime.dispose())
    await runtime.start()

    const proj = await runtime.createProject({
      name: 'Batch Barrier Project',
      repos: [{ id: 'r1', path: repo, machine: null, defaultBranch: 'main' }],
    })
    const main = await runtime.launchMain(proj.slug)

    // 1. 3-thread batch with waiting_human mid-batch
    const prop1 = await runtime.proposeThreads(
      proj.slug,
      [{ title: 'Slice A' }, { title: 'Slice B' }, { title: 'Slice C' }],
      { notifyMain: true, summary: 'Parallel feature' },
    )
    expect(prop1.notifyMain).toBe(true)
    const batch1 = await runtime.startAllProposedThreads(proj.slug, prop1.id, {
      runSetupScript: false,
    })
    const [a, b, c] = batch1.started
    expect(a!.thread.origin).toBe('main_propose')
    expect(a!.thread.proposalId).toBe(prop1.id)
    expect(a!.thread.notifyMainOnComplete).toBe(true)

    // A completes -> 0 Main wakes (B, C working)
    fake.updateTerminal(a!.terminal.address, {
      status: { state: 'done', msg: 'A done' },
      turn: 1,
    })
    await runtime.reconcileNow()
    await runtime.flushPendingWakes(proj.slug)
    expect(fake.sentMessages).toHaveLength(0)

    // B completes -> 0 Main wakes (C working)
    fake.updateTerminal(b!.terminal.address, {
      status: { state: 'done', msg: 'B done' },
      turn: 1,
    })
    await runtime.reconcileNow()
    await runtime.flushPendingWakes(proj.slug)
    expect(fake.sentMessages).toHaveLength(0)

    // C hits waiting_human -> wakes Main IMMEDIATELY for C only; A & B remain held in barrier
    fake.updateTerminal(c!.terminal.address, {
      status: { state: 'blocked', msg: 'Approve schema?' },
      turn: 1,
    })
    await runtime.reconcileNow()
    await runtime.flushPendingWakes(proj.slug)
    expect(fake.sentMessages).toHaveLength(1)
    expect(fake.sentMessages[0]!.text).toContain(`[[thread:${c!.thread.id}]]`)
    expect(fake.sentMessages[0]!.text).toContain('waiting for human input')
    expect(fake.sentMessages[0]!.text).not.toContain(
      `[[thread:${a!.thread.id}]]`,
    )

    // C resumes working then completes -> Barrier fires ONCE with A, B, and C!
    fake.updateTerminal(c!.terminal.address, {
      status: { state: 'working' },
      turn: 1,
    })
    await runtime.reconcileNow()
    fake.updateTerminal(c!.terminal.address, {
      status: { state: 'done', msg: 'C done' },
      turn: 2,
    })
    await runtime.reconcileNow()
    await runtime.flushPendingWakes(proj.slug)

    expect(fake.sentMessages).toHaveLength(2)
    const batchWake = fake.sentMessages[1]!.text
    expect(batchWake).toContain('[Project Thread Update · 3 updates coalesced]')
    expect(batchWake).toContain(`[[thread:${a!.thread.id}]]`)
    expect(batchWake).toContain(`[[thread:${b!.thread.id}]]`)
    expect(batchWake).toContain(`[[thread:${c!.thread.id}]]`)
    expect(batchWake).not.toContain('waiting for human input')
    expect(runtime.listPendingMainUpdates(proj.slug)).toHaveLength(0)

    const threadsAfter1 = await runtime.listThreads(proj.slug)
    for (const id of [a!.thread.id, b!.thread.id, c!.thread.id]) {
      expect(threadsAfter1.find((t) => t.id === id)?.notifyMainOnComplete).toBe(
        false,
      )
    }

    // 2. Mid-batch failure: sibling crashes -> wakes Main immediately, clears armed bit,
    //    and remaining siblings still release cleanly without deadlocking or duplicating failure!
    const prop2 = await runtime.proposeThreads(
      proj.slug,
      [{ title: 'Fail Sibling' }, { title: 'Healthy Sibling' }],
      { notifyMain: false },
    )
    // Override notifyMain: true at start time!
    const batch2 = await runtime.startAllProposedThreads(proj.slug, prop2.id, {
      notifyMain: true,
      runSetupScript: false,
    })
    const [fSib, okSib] = batch2.started
    fake.updateTerminal(fSib!.terminal.address, {
      state: 'finished',
      exit_code: 1,
      reason: 'crashed',
      status: { state: 'error', msg: 'Build failed' },
    })
    await runtime.reconcileNow()
    await runtime.flushPendingWakes(proj.slug)
    expect(fake.sentMessages).toHaveLength(3)
    expect(fake.sentMessages[2]!.text).toContain(
      `[[thread:${fSib!.thread.id}]]`,
    )
    expect(fake.sentMessages[2]!.text).toContain('failed')

    fake.updateTerminal(okSib!.terminal.address, {
      status: { state: 'done', msg: 'Healthy completed' },
      turn: 1,
    })
    await runtime.reconcileNow()
    await runtime.flushPendingWakes(proj.slug)
    expect(fake.sentMessages).toHaveLength(4)
    expect(fake.sentMessages[3]!.text).toContain(
      `[[thread:${okSib!.thread.id}]]`,
    )
    expect(fake.sentMessages[3]!.text).not.toContain(
      `[[thread:${fSib!.thread.id}]]`,
    )

    // 3. Partial start (only 2 of 3 items started) + manual resolveThread releasing barrier
    const prop3 = await runtime.proposeThreads(
      proj.slug,
      [
        { title: 'Partial 1' },
        { title: 'Partial 2' },
        { title: 'Never Started 3' },
      ],
      { notifyMain: true },
    )
    const p1 = await runtime.startProposedThread(
      proj.slug,
      prop3.id,
      prop3.items[0]!.id,
      { runSetupScript: false },
    )
    const p2 = await runtime.startProposedThread(
      proj.slug,
      prop3.id,
      prop3.items[1]!.id,
      { runSetupScript: false },
    )
    fake.updateTerminal(p1.launched.terminal.address, {
      status: { state: 'done', msg: 'Partial 1 ready' },
      turn: 1,
    })
    await runtime.reconcileNow()
    await runtime.flushPendingWakes(proj.slug)
    expect(fake.sentMessages).toHaveLength(4) // Waiting for Partial 2 (NOT item 3)

    // Resolving Partial 2 releases barrier for Partial 1!
    await runtime.resolveThread(proj.slug, p2.launched.thread.id)
    await runtime.flushPendingWakes(proj.slug)
    expect(fake.sentMessages).toHaveLength(5)
    expect(fake.sentMessages[4]!.terminal).toBe(main.terminal.address)
    expect(fake.sentMessages[4]!.text).toContain(
      `[[thread:${p1.launched.thread.id}]]`,
    )

    // Resolve fSib before restart test so catchUpAttention reflects only the restart scenario
    await runtime.resolveThread(proj.slug, fSib!.thread.id)

    // 4. Desktop restart catch-up: thread X finished before restart, thread Y finishes offline,
    //    and a silent thread Z finishes offline -> restart wakes ONCE with X + Y only (never Z)!
    const silentOffline = await runtime.spawnThread(proj.slug, {
      title: 'Silent Offline Z',
      notifyMain: false,
    })
    const prop4 = await runtime.proposeThreads(
      proj.slug,
      [{ title: 'Restart X' }, { title: 'Restart Y' }],
      { notifyMain: true },
    )
    const batch4 = await runtime.startAllProposedThreads(proj.slug, prop4.id, {
      runSetupScript: false,
    })
    const [rx, ry] = batch4.started
    fake.updateTerminal(rx!.terminal.address, {
      status: { state: 'done', msg: 'X done pre-restart' },
      turn: 1,
    })
    await runtime.reconcileNow()
    await runtime.flushPendingWakes(proj.slug)
    expect(fake.sentMessages).toHaveLength(5) // Waiting on Y

    await runtime.dispose()

    // While runtime is down, BOTH Y (armed) and Z (silent) finish!
    fake.terminals.set(ry!.terminal.address, {
      ...fake.terminals.get(ry!.terminal.address)!,
      status: { state: 'done', msg: 'Y done offline' },
      turn: 1,
    })
    fake.terminals.set(silentOffline.terminal.address, {
      ...fake.terminals.get(silentOffline.terminal.address)!,
      status: { state: 'done', msg: 'Z done offline' },
      turn: 1,
    })

    const restarted = new ProjectRuntime({
      herdr: fake.host,
      paths: { agentDir, env: {} },
      launchOptions: { home: fakeHome, env: {} },
      wakeBatchWindowMs: 25,
      notificationOptions: { coalesceWindowMs: 15 },
      routinePollIntervalMs: 0,
      sleepPolicyOptions: { sweepIntervalMs: 0 },
    })
    cleanupCallbacks.push(() => restarted.dispose())
    await restarted.start()
    await restarted.flushPendingWakes(proj.slug)

    expect(fake.sentMessages).toHaveLength(6)
    const restartMsg = fake.sentMessages[5]!.text
    expect(restartMsg).toContain(
      '[Project Thread Update · 2 updates coalesced]',
    )
    expect(restartMsg).toContain(`[[thread:${rx!.thread.id}]]`)
    expect(restartMsg).toContain(`[[thread:${ry!.thread.id}]]`)
    expect(restartMsg).not.toContain(`[[thread:${silentOffline.thread.id}]]`)
    expect(
      restarted.listPendingMainUpdates(proj.slug).map((u) => u.threadId),
    ).toEqual([silentOffline.thread.id])

    // 5. Crash-window restart catch-up: both armed siblings ALREADY persisted `ready_for_review`
    //    on disk before crash -> restart catchUpProposalBarriers releases barrier once with 0 transitions!
    await restarted.store.upsertThread(proj.slug, {
      id: 'thr_crash_a',
      title: 'Crash Sibling A',
      terminalAddress: 'term-crash-a',
      machine: null,
      engine: 'claude',
      origin: 'main_propose',
      proposalId: 'prop_crash_catchup',
      notifyMainOnComplete: true,
      status: 'ready_for_review',
      pinned: false,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    })
    await restarted.store.upsertThread(proj.slug, {
      id: 'thr_crash_b',
      title: 'Crash Sibling B',
      terminalAddress: 'term-crash-b',
      machine: null,
      engine: 'claude',
      origin: 'main_propose',
      proposalId: 'prop_crash_catchup',
      notifyMainOnComplete: true,
      status: 'ready_for_review',
      pinned: false,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    })
    fake.terminals.set(
      'term-crash-a',
      makeTerminalRecord('term-crash-a', {
        cwd: repo,
        state: 'live',
        status: { state: 'done', msg: 'Crash A ready' },
        turn: 1,
        labels: {
          [PROJECT_LABEL_KEY]: proj.slug,
          [PROJECT_ROLE_LABEL_KEY]: 'thread',
          [PROJECT_THREAD_LABEL_KEY]: 'thr_crash_a',
        },
      }),
    )
    fake.terminals.set(
      'term-crash-b',
      makeTerminalRecord('term-crash-b', {
        cwd: repo,
        state: 'live',
        status: { state: 'done', msg: 'Crash B ready' },
        turn: 1,
        labels: {
          [PROJECT_LABEL_KEY]: proj.slug,
          [PROJECT_ROLE_LABEL_KEY]: 'thread',
          [PROJECT_THREAD_LABEL_KEY]: 'thr_crash_b',
        },
      }),
    )
    await restarted.reconcileNow({ catchUpAttention: true })
    await restarted.flushPendingWakes(proj.slug)
    expect(fake.sentMessages).toHaveLength(7)
    expect(fake.sentMessages[6]!.text).toContain('[[thread:thr_crash_a]]')
    expect(fake.sentMessages[6]!.text).toContain('[[thread:thr_crash_b]]')
    const crashStored = await restarted.listThreads(proj.slug)
    expect(
      crashStored.find((t) => t.id === 'thr_crash_a')?.notifyMainOnComplete,
    ).toBe(false)
    expect(
      crashStored.find((t) => t.id === 'thr_crash_b')?.notifyMainOnComplete,
    ).toBe(false)

    // 6. Mid-batch waiting_human -> finished(exit_code=1) wakes Main urgently, releases
    //    waiting sibling from Batch Barrier, and NEVER spams on steady-state snapshots or later rm!
    const prop6 = await restarted.proposeThreads(
      proj.slug,
      [{ title: 'WH Crash Sibling A' }, { title: 'WH Crash Sibling B' }],
      { notifyMain: true },
    )
    const batch6 = await restarted.startAllProposedThreads(
      proj.slug,
      prop6.id,
      { runSetupScript: false },
    )
    const [whA, whB] = batch6.started
    fake.updateTerminal(whA!.terminal.address, {
      status: { state: 'done', msg: 'WH A ready' },
      turn: 1,
    })
    await restarted.reconcileNow()
    await restarted.flushPendingWakes(proj.slug)
    expect(fake.sentMessages).toHaveLength(7) // Holding for whB

    fake.updateTerminal(whB!.terminal.address, {
      status: { state: 'blocked', msg: 'Approve migration?' },
    })
    await restarted.reconcileNow()
    await restarted.flushPendingWakes(proj.slug)
    expect(fake.sentMessages).toHaveLength(8) // Urgent waiting_human wake for whB
    expect(fake.sentMessages[7]!.text).toContain('waiting for human input')
    expect(
      (await restarted.listThreads(proj.slug)).find(
        (t) => t.id === whB!.thread.id,
      )?.notifyMainOnComplete,
    ).toBe(true)

    // Now whB crashes while in waiting_human (steady-state, catchUpAttention: false)!
    fake.updateTerminal(whB!.terminal.address, {
      state: 'finished',
      exit_code: 1,
      status: { state: 'blocked', msg: 'Approve migration?' },
    })
    await restarted.reconcileNow()
    await restarted.flushPendingWakes(proj.slug)
    expect(fake.sentMessages).toHaveLength(9)
    const crashBatchMsg = fake.sentMessages[8]!.text
    expect(crashBatchMsg).toContain(`[[thread:${whB!.thread.id}]]`)
    expect(crashBatchMsg).toContain('failed')
    expect(crashBatchMsg).toContain(`[[thread:${whA!.thread.id}]]`)
    const afterCrashThreads = await restarted.listThreads(proj.slug)
    expect(
      afterCrashThreads.find((t) => t.id === whA!.thread.id)
        ?.notifyMainOnComplete,
    ).toBe(false)
    expect(
      afterCrashThreads.find((t) => t.id === whB!.thread.id)
        ?.notifyMainOnComplete,
    ).toBe(false)

    // Steady-state reconcile and subsequent terminal removal MUST NOT spam!
    await restarted.reconcileNow()
    await restarted.flushPendingWakes(proj.slug)
    expect(fake.sentMessages).toHaveLength(9)
    fake.terminals.delete(whB!.terminal.address)
    await restarted.reconcileNow()
    await restarted.flushPendingWakes(proj.slug)
    expect(fake.sentMessages).toHaveLength(9)

    // 7. Mid-batch waiting_human -> disappeared (steady-state) wakes Main urgently, releases
    //    waiting sibling from Batch Barrier, and NEVER spams on subsequent snapshots!
    const prop7 = await restarted.proposeThreads(
      proj.slug,
      [{ title: 'WH Gone Sibling C' }, { title: 'WH Gone Sibling D' }],
      { notifyMain: true },
    )
    const batch7 = await restarted.startAllProposedThreads(
      proj.slug,
      prop7.id,
      { runSetupScript: false },
    )
    const [whC, whD] = batch7.started
    fake.updateTerminal(whC!.terminal.address, {
      status: { state: 'done', msg: 'WH C ready' },
      turn: 1,
    })
    await restarted.reconcileNow()
    await restarted.flushPendingWakes(proj.slug)
    expect(fake.sentMessages).toHaveLength(9) // Holding for whD

    fake.updateTerminal(whD!.terminal.address, {
      status: { state: 'blocked', msg: 'Approve secret read?' },
    })
    await restarted.reconcileNow()
    await restarted.flushPendingWakes(proj.slug)
    expect(fake.sentMessages).toHaveLength(10)

    // whD vanishes from hc while still waiting_human!
    fake.terminals.delete(whD!.terminal.address)
    await restarted.reconcileNow()
    await restarted.flushPendingWakes(proj.slug)
    expect(fake.sentMessages).toHaveLength(11)
    const goneBatchMsg = fake.sentMessages[10]!.text
    expect(goneBatchMsg).toContain(`[[thread:${whD!.thread.id}]]`)
    expect(goneBatchMsg).toContain('terminal_not_found')
    expect(goneBatchMsg).toContain(`[[thread:${whC!.thread.id}]]`)
    const afterGoneThreads = await restarted.listThreads(proj.slug)
    expect(
      afterGoneThreads.find((t) => t.id === whC!.thread.id)
        ?.notifyMainOnComplete,
    ).toBe(false)
    expect(
      afterGoneThreads.find((t) => t.id === whD!.thread.id)
        ?.notifyMainOnComplete,
    ).toBe(false)

    await restarted.reconcileNow()
    await restarted.flushPendingWakes(proj.slug)
    expect(fake.sentMessages).toHaveLength(11)
  })

  test('reportThreadToMain enforces same-turn dedup, 30s fallback cooldown, 2000-char cap, and reconciler double-wake suppression', async () => {
    const agentDir = makeTempDir('vp-sw-rep-agent-')
    const fakeHome = makeTempDir('vp-sw-rep-home-')
    const repo = initGitRepo('sw-rep')
    const fake = createFakeHost(fakeHome)
    cleanupCallbacks.push(() => fake.dispose())

    let nowMs = 1_000_000
    const runtime = new ProjectRuntime({
      herdr: fake.host,
      paths: { agentDir, env: {} },
      launchOptions: { home: fakeHome, env: {} },
      wakeBatchWindowMs: 25,
      notificationOptions: { coalesceWindowMs: 15 },
      routinePollIntervalMs: 0,
      sleepPolicyOptions: { sweepIntervalMs: 0 },
      now: () => nowMs,
    })
    cleanupCallbacks.push(() => runtime.dispose())
    await runtime.start()

    const proj = await runtime.createProject({
      name: 'Report Guard',
      repos: [{ id: 'r1', path: repo, machine: null, defaultBranch: 'main' }],
    })
    const main = await runtime.launchMain(proj.slug)
    const worker = await runtime.spawnThread(proj.slug, {
      title: 'Reporter Worker',
      notifyMain: true,
    })

    // Working on turn 0 -> first report accepted & caps > 2,000 chars
    const longSummary = `HEAD_MARKER ${'x'.repeat(2_500)} TAIL_MARKER`
    const first = await runtime.reportThreadToMain(
      proj.slug,
      worker.thread.id,
      longSummary,
    )
    expect(first).toEqual({ accepted: true })

    // Second report in same working turn -> rate_limited!
    nowMs += 5_000
    const second = await runtime.reportThreadToMain(
      proj.slug,
      worker.thread.id,
      'Duplicate report',
    )
    expect(second.accepted).toBe(false)
    if (!second.accepted) {
      expect(second.reason).toBe('rate_limited')
      expect(second.retryAfterMs).toBe(25_000)
    }

    await runtime.flushPendingWakes(proj.slug)
    expect(fake.sentMessages).toHaveLength(1)
    expect(fake.sentMessages[0]!.terminal).toBe(main.terminal.address)
    expect(fake.sentMessages[0]!.text).toContain('HEAD_MARKER')
    expect(fake.sentMessages[0]!.text).toContain('TAIL_MARKER')
    expect(fake.sentMessages[0]!.text.length).toBeLessThan(2_400)

    // Worker finishes turn (turn 0 -> 1) -> reconciler MUST NOT double-wake Main or pollute pendingMainUpdates!
    fake.updateTerminal(worker.terminal.address, {
      status: { state: 'done', msg: 'Finished turn' },
      turn: 1,
    })
    await runtime.reconcileNow()
    await runtime.flushPendingWakes(proj.slug)
    expect(fake.sentMessages).toHaveLength(1)
    expect(runtime.listPendingMainUpdates(proj.slug)).toHaveLength(0)

    // Still settled at turn 1 -> rate_limited!
    const sameTurnAfterDone = await runtime.reportThreadToMain(
      proj.slug,
      worker.thread.id,
      'Still turn 1',
    )
    expect(sameTurnAfterDone.accepted).toBe(false)

    // Real hc semantics: Turn 2 starts working while completed-turn counter is STILL 1!
    // Must be accepted immediately (NOT locked out by `samePositiveTurn`), then deduped within Turn 2.
    fake.updateTerminal(worker.terminal.address, {
      status: { state: 'working' },
      turn: 1,
    })
    const turn2Report = await runtime.reportThreadToMain(
      proj.slug,
      worker.thread.id,
      'Turn 2 escalation',
    )
    expect(turn2Report).toEqual({ accepted: true })
    const turn2Dup = await runtime.reportThreadToMain(
      proj.slug,
      worker.thread.id,
      'Turn 2 duplicate',
    )
    expect(turn2Dup.accepted).toBe(false)
    await runtime.flushPendingWakes(proj.slug)
    expect(fake.sentMessages).toHaveLength(2)
    expect(fake.sentMessages[1]!.text).toContain('Turn 2 escalation')

    // Turn 2 finishes (`turn: 1 -> 2`) -> reconciler suppresses duplicate wake!
    fake.updateTerminal(worker.terminal.address, {
      status: { state: 'done', msg: 'Finished turn 2' },
      turn: 2,
    })
    await runtime.reconcileNow()
    await runtime.flushPendingWakes(proj.slug)
    expect(fake.sentMessages).toHaveLength(2)
    expect(runtime.listPendingMainUpdates(proj.slug)).toHaveLength(0)

    // Also verify reporting while settled (`done`, turn=2) -> duplicate rejected -> Turn 3 `working(2)` accepted!
    const settledWorker = await runtime.spawnThread(proj.slug, {
      title: 'Post-Done Reporter',
    })
    fake.updateTerminal(settledWorker.terminal.address, {
      status: { state: 'done', msg: 'Done T1' },
      turn: 1,
    })
    await runtime.reconcileNow()
    expect(
      await runtime.reportThreadToMain(
        proj.slug,
        settledWorker.thread.id,
        'Post-done T1 summary',
      ),
    ).toEqual({ accepted: true })
    expect(
      (
        await runtime.reportThreadToMain(
          proj.slug,
          settledWorker.thread.id,
          'Post-done T1 dup',
        )
      ).accepted,
    ).toBe(false)
    fake.updateTerminal(settledWorker.terminal.address, {
      status: { state: 'working' },
      turn: 1,
    })
    expect(
      await runtime.reportThreadToMain(
        proj.slug,
        settledWorker.thread.id,
        'Working T2 report',
      ),
    ).toEqual({ accepted: true })

    // No-turn engine (`turn === 0` idle): 30s fallback cooldown enforced then opens after 30s
    const zeroTurnWorker = await runtime.spawnThread(proj.slug, {
      title: 'Zero Turn Engine',
    })
    fake.updateTerminal(zeroTurnWorker.terminal.address, {
      status: { state: 'idle' },
      turn: 0,
    })
    expect(
      await runtime.reportThreadToMain(
        proj.slug,
        zeroTurnWorker.thread.id,
        'First zero-turn report',
      ),
    ).toEqual({ accepted: true })
    nowMs += 10_000
    const cooled = await runtime.reportThreadToMain(
      proj.slug,
      zeroTurnWorker.thread.id,
      'Too soon',
    )
    expect(cooled).toEqual({
      accepted: false,
      reason: 'rate_limited',
      retryAfterMs: 20_000,
    })
    nowMs += 20_000
    expect(
      await runtime.reportThreadToMain(
        proj.slug,
        zeroTurnWorker.thread.id,
        'After 30s cooldown',
      ),
    ).toEqual({ accepted: true })
  })

  test('piggyback delta wires dispatch-core send + queue-dispatch, preserves concurrent seq > watermark, skips /slash & non-Main, and strips cleanly in plain-preview', async () => {
    const rootDir = makeTempDir('vp-sw-piggy-')
    const agentDir = join(rootDir, 'agent')
    const core = new FakeHerdrCore()
    cleanupCallbacks.push(() => core.close())

    const mainAddr = 't-main'
    const workerAddr = 't-worker'
    core.terminals.set(
      mainAddr,
      makeTerminalRecord(mainAddr, {
        argv: ['claude'],
        cwd: rootDir,
        state: 'live',
        status: { state: 'idle', app: 'claude' },
        labels: {
          [PROJECT_LABEL_KEY]: 'piggy-proj',
          [PROJECT_ROLE_LABEL_KEY]: 'main',
        },
      }),
    )
    core.terminals.set(
      workerAddr,
      makeTerminalRecord(workerAddr, {
        argv: ['claude'],
        cwd: rootDir,
        state: 'live',
        status: { state: 'idle', app: 'claude' },
        labels: {
          [PROJECT_LABEL_KEY]: 'piggy-proj',
          [PROJECT_ROLE_LABEL_KEY]: 'thread',
        },
      }),
    )
    await core.listen()

    const herdrRuntime = createHerdrRuntime(
      { socketPath: core.socketPath, home: rootDir },
      { userDataDir: rootDir, sleepOptions: { sweepIntervalMs: 0 } },
    )
    cleanupCallbacks.push(() => herdrRuntime.dispose())
    herdrRuntime.client.start()
    await waitFor(
      () => herdrRuntime.client.getSnapshot().connection === 'connected',
      2_000,
      'herdr connected',
    )

    const wiring = createDesktopProjectsWiring({
      herdrRuntime,
      agentDir,
      runtimeOptions: {
        sleepPolicyOptions: { sweepIntervalMs: 0 },
        routinePollIntervalMs: 0,
      },
    })
    cleanupCallbacks.push(() => wiring.dispose())
    await wiring.start()

    const proj = await wiring.runtime.createProject({
      name: 'Piggy Proj',
      slug: 'piggy-proj',
    })
    await wiring.runtime.updateProject(proj.slug, {
      mainTerminalAddress: mainAddr,
    })

    // Seed pending update
    const entry1 = wiring.runtime.pendingUpdates.record({
      projectSlug: proj.slug,
      threadId: 'thr_auth',
      threadTitle: 'Fix [OAuth] redirect',
      status: 'ready_for_review',
      kind: 'completed',
      summary: 'Updated callback validation and tests pass.',
      updatedAt: Date.now(),
    })

    const fakeSender = {
      id: 1,
      isDestroyed: () => false,
      sendEvent: () => {},
    }

    // 1. Slash command to Main MUST NOT inject trailer or consume pendingMainUpdates!
    //    (On `claude`, pure single-line `/compact` stays single-line and uses raw-slash attach, 0 `terminal.send` calls.)
    await herdrRuntime.handleRequest(fakeSender, {
      method: 'send',
      terminal: mainAddr,
      text: '/compact',
    })
    expect(core.calls.filter((c) => c.method === 'terminal.send')).toHaveLength(
      0,
    )
    expect(core.calls.some((c) => c.method === 'terminal.attach')).toBe(true)
    expect(wiring.runtime.listPendingMainUpdates(proj.slug)).toHaveLength(1)

    // Standard-mode slash command (e.g. codex Main) also sends pure `/model` via `terminal.send` without trailer!
    const codexMainAddr = 't-codex-main'
    core.terminals.set(
      codexMainAddr,
      makeTerminalRecord(codexMainAddr, {
        argv: ['codex'],
        cwd: rootDir,
        state: 'live',
        status: { state: 'idle', app: 'codex' },
        labels: {
          [PROJECT_LABEL_KEY]: 'piggy-proj',
          [PROJECT_ROLE_LABEL_KEY]: 'main',
        },
      }),
    )
    core.latestConnection().sendEvent({
      method: 'event',
      params: {
        seq: ++core.seq,
        type: 'created',
        terminal: codexMainAddr,
        data: core.terminals.get(codexMainAddr)!,
      },
    })
    await waitFor(
      () =>
        herdrRuntime.client
          .getSnapshot()
          .terminals.some((t) => t.address === codexMainAddr),
      2_000,
      'codex main terminal observed',
    )
    await herdrRuntime.handleRequest(fakeSender, {
      method: 'send',
      terminal: codexMainAddr,
      text: '/model gpt-5.4',
    })
    const codexSlashCall = core.calls
      .filter((c) => c.method === 'terminal.send')
      .at(-1)
    expect(codexSlashCall?.params?.text).toBe('/model gpt-5.4')
    expect(wiring.runtime.listPendingMainUpdates(proj.slug)).toHaveLength(1)

    // 2. Message to Worker thread MUST NOT inject trailer or consume pendingMainUpdates!
    await herdrRuntime.handleRequest(fakeSender, {
      method: 'send',
      terminal: workerAddr,
      text: 'Please add a test',
    })
    const workerCall = core.calls
      .filter((c) => c.method === 'terminal.send')
      .at(-1)
    expect(workerCall?.params?.text).toBe('Please add a test')
    expect(wiring.runtime.listPendingMainUpdates(proj.slug)).toHaveLength(1)

    // 3. Normal user message to Main piggybacks trailer AND consumes watermark on success!
    await herdrRuntime.handleRequest(fakeSender, {
      method: 'send',
      terminal: mainAddr,
      text: 'What should we ship next?',
    })
    const mainCall = core.calls
      .filter((c) => c.method === 'terminal.send')
      .at(-1)
    const sentWire = String(mainCall?.params?.text ?? '')
    expect(sentWire).toContain('What should we ship next?')
    expect(sentWire).toContain('[Vela project updates since your last turn:')
    expect(sentWire).toContain('[[thread:thr_auth]] Fix [OAuth] redirect')
    expect(wiring.runtime.listPendingMainUpdates(proj.slug)).toHaveLength(0)

    // Verify display projection strips trailer cleanly (including [brackets] in title!)
    expect(stripProjectUpdatesTrailer(sentWire)).toBe(
      'What should we ship next?',
    )
    expect(normalizeUserTurnDisplay(sentWire).displayText).toBe(
      'What should we ship next?',
    )

    // 4. Watermark concurrency: concurrent update with seq > watermark survives consume(watermark)!
    const eA = wiring.runtime.pendingUpdates.record({
      projectSlug: proj.slug,
      threadId: 'thr_a',
      threadTitle: 'Task A',
      status: 'ready_for_review',
      kind: 'completed',
      summary: 'A ready',
      updatedAt: Date.now(),
    })
    const peeked = wiring.runtime.peekPendingMainUpdates(proj.slug)
    expect(peeked.watermark).toBe(eA.seq)
    const eB = wiring.runtime.pendingUpdates.record({
      projectSlug: proj.slug,
      threadId: 'thr_b',
      threadTitle: 'Task B',
      status: 'ready_for_review',
      kind: 'completed',
      summary: 'B arrived mid-send',
      updatedAt: Date.now(),
    })
    expect(eB.seq).toBeGreaterThan(peeked.watermark)
    expect(
      wiring.runtime.consumePendingMainUpdates(proj.slug, peeked.watermark),
    ).toBe(1)
    const remaining = wiring.runtime.listPendingMainUpdates(proj.slug)
    expect(remaining.map((r) => r.threadId)).toEqual(['thr_b'])

    // 5. Queue-dispatch path (`enqueueMessage` auto-drain to Main) ALSO piggybacks & consumes!
    herdrRuntime.queueService.enqueueMessage({
      terminal: mainAddr,
      text: 'Queued follow-up to Main',
    })
    await waitFor(
      () =>
        core.calls
          .filter((c) => c.method === 'terminal.send')
          .some((c) =>
            String(c.params?.text ?? '').includes('Queued follow-up to Main'),
          ),
      2_000,
      'queued message sent to Main',
    )
    const queuedCall = core.calls
      .filter((c) => c.method === 'terminal.send')
      .find((c) =>
        String(c.params?.text ?? '').includes('Queued follow-up to Main'),
      )
    expect(String(queuedCall?.params?.text ?? '')).toContain(
      '[[thread:thr_b]] Task B',
    )
    expect(wiring.runtime.listPendingMainUpdates(proj.slug)).toHaveLength(0)

    // 6. RPC `pendingMainUpdates` list / sync / dismiss
    wiring.runtime.pendingUpdates.record({
      projectSlug: proj.slug,
      threadId: 'thr_sync',
      threadTitle: 'Manual Sync Thread',
      status: 'ready_for_review',
      kind: 'completed',
      summary: 'Ready for summarize button',
      updatedAt: Date.now(),
    })
    const listed = (await wiring.dispatchLocalRequest({
      method: 'pendingMainUpdates',
      action: 'list',
      projectSlug: proj.slug,
    })) as Array<{ threadId: string }>
    expect(listed.map((i) => i.threadId)).toEqual(['thr_sync'])

    const synced = (await wiring.dispatchLocalRequest({
      method: 'pendingMainUpdates',
      action: 'sync',
      projectSlug: proj.slug,
    })) as { syncedCount: number; delivered: boolean }
    expect(synced.delivered).toBe(true)
    expect(synced.syncedCount).toBe(1)
    expect(wiring.runtime.listPendingMainUpdates(proj.slug)).toHaveLength(0)

    wiring.runtime.pendingUpdates.record({
      projectSlug: proj.slug,
      threadId: 'thr_dismiss',
      threadTitle: 'Dismissable',
      status: 'done',
      kind: 'resolved',
      summary: '',
      updatedAt: Date.now(),
    })
    const dismissed = (await wiring.dispatchLocalRequest({
      method: 'pendingMainUpdates',
      action: 'dismiss',
      projectSlug: proj.slug,
    })) as { dismissedCount: number }
    expect(dismissed.dismissedCount).toBe(1)
    expect(wiring.runtime.listPendingMainUpdates(proj.slug)).toHaveLength(0)

    // 7. Comprehensive trailer stripping edge cases (truncated previews, attachments, /ui combined, normal prose)
    const trailer = formatProjectUpdatesTrailer([entry1])
    const combinedWithUi = `${formatUiTurnPrompt('Compare options')}\n\n${trailer}`
    expect(normalizeUserTurnDisplay(combinedWithUi).displayText).toBe(
      'Compare options',
    )
    expect(
      stripProjectUpdatesTrailer(`Check\n\n${trailer}\n/tmp/upload/img.png`),
    ).toBe('Check\n/tmp/upload/img.png')
    expect(
      stripProjectUpdatesTrailer(
        `Check ${trailer.replace(/\s+/g, ' ').slice(0, 70)}…`,
      ),
    ).toBe('Check')
    expect(
      stripProjectUpdatesTrailer('Check [Vela project updates since yo…'),
    ).toBe('Check')
    expect(
      stripProjectUpdatesTrailer('Explain [Vela project updates] format'),
    ).toBe('Explain [Vela project updates] format')

    // 8. Disposing Projects wiring clears HerdrRuntime send decorator hook!
    wiring.runtime.pendingUpdates.record({
      projectSlug: proj.slug,
      threadId: 'thr_after_dispose',
      threadTitle: 'After Dispose',
      status: 'ready_for_review',
      kind: 'completed',
      summary: 'Must not attach after dispose',
      updatedAt: Date.now(),
    })
    await wiring.dispose()
    await herdrRuntime.handleRequest(fakeSender, {
      method: 'send',
      terminal: mainAddr,
      text: 'Plain send after dispose',
    })
    const postDisposeCall = core.calls
      .filter((c) => c.method === 'terminal.send')
      .at(-1)
    expect(postDisposeCall?.params?.text).toBe('Plain send after dispose')
  })

  test('Routine explicit target: zero-repo main never self-wakes, thread rejects zero-repo, and repo thread respects notifyMain + deduplicates', async () => {
    const rootDir = makeTempDir('vp-sw-rtn-')
    const agentDir = join(rootDir, 'agent')
    const repoDir = initGitRepo('sw-rtn')
    const core = new FakeHerdrCore()
    cleanupCallbacks.push(() => core.close())

    core.terminals.set(
      'live-main',
      makeTerminalRecord('live-main', {
        argv: ['claude'],
        cwd: rootDir,
        state: 'live',
        turn: 1,
        status: { state: 'idle', app: 'claude' },
        status_ms: 50,
      }),
    )
    await core.listen()

    const herdrRuntime = createHerdrRuntime(
      { socketPath: core.socketPath, home: rootDir },
      { userDataDir: rootDir, sleepOptions: { sweepIntervalMs: 0 } },
    )
    cleanupCallbacks.push(() => herdrRuntime.dispose())
    herdrRuntime.client.start()
    await waitFor(
      () => herdrRuntime.client.getSnapshot().connection === 'connected',
      2_000,
      'herdr connected',
    )

    let mainMessages: Message[] = []
    const origGetTranscript = herdrRuntime.transcriptService.getTranscript.bind(
      herdrRuntime.transcriptService,
    )
    herdrRuntime.transcriptService.getTranscript = async (
      address,
      watch,
      fresh,
    ) => {
      if (address === 'live-main') {
        return {
          terminal: address,
          binding: { kind: 'unbound', engine: 'claude', reason: 'none' },
          messages: [...mainMessages],
          hasEarlier: false,
          totalLines: mainMessages.length,
        }
      }
      return origGetTranscript(address, watch, fresh)
    }

    const wiring = createDesktopProjectsWiring({
      herdrRuntime,
      agentDir,
      routineTimeoutMs: 5_000,
      runtimeOptions: {
        wakeBatchWindowMs: 15,
        notificationOptions: { coalesceWindowMs: 15 },
        sleepPolicyOptions: { sweepIntervalMs: 0 },
        routinePollIntervalMs: 0,
      },
    })
    cleanupCallbacks.push(() => wiring.dispose())
    await wiring.start()

    const notifications: ProjectRuntimeEvent[] = []
    wiring.runtime.subscribe((ev) => {
      if (ev.type === 'project_notification') notifications.push(ev)
    })

    const conn = core.latestConnection()
    const emitEvent = (
      type: string,
      terminal: string,
      data?: Record<string, unknown>,
    ) =>
      conn.sendEvent({
        method: 'event',
        params: { seq: ++core.seq, type, terminal, ...(data ? { data } : {}) },
      })

    // 1. Zero-repo project: `target: 'thread'` MUST fail loudly on upsert!
    const noRepoProj = await wiring.runtime.createProject({
      name: 'No Repo Project',
    })
    await wiring.runtime.updateProject(noRepoProj.slug, {
      mainTerminalAddress: 'live-main',
    })
    await expect(
      wiring.dispatchLocalRequest({
        method: 'routines',
        action: 'upsert',
        projectSlug: noRepoProj.slug,
        routine: {
          name: 'Invalid Thread Routine',
          prompt: 'Run tests',
          enabled: true,
          trigger: { kind: 'cron', expression: '0 9 * * *' },
          target: 'thread',
        },
      }),
    ).rejects.toThrow(/requires at least one repository/i)

    // 2. Zero-repo project `target: 'main'` non-silent output:
    //    notifies human AND NEVER self-wakes live-main!
    const mainRtn = (await wiring.dispatchLocalRequest({
      method: 'routines',
      action: 'upsert',
      projectSlug: noRepoProj.slug,
      routine: {
        name: 'Morning Digest',
        prompt: 'Summarize inbox',
        enabled: true,
        trigger: { kind: 'cron', expression: '0 9 * * *' },
        target: 'main',
      },
    })) as { id: string }

    const runPromise = wiring.dispatchLocalRequest({
      method: 'routines',
      action: 'runNow',
      projectSlug: noRepoProj.slug,
      routineId: mainRtn.id,
    }) as Promise<{ status: string; silent: boolean; output?: string }>

    await waitFor(
      () => core.calls.filter((c) => c.method === 'terminal.send').length === 1,
      2_000,
      'routine prompt sent to live-main',
    )
    emitEvent('status', 'live-main', {
      status: { state: 'working', app: 'claude' },
      status_ms: 100,
    })
    mainMessages = [
      {
        id: 'a1',
        sessionId: 's1',
        role: 'assistant',
        text: '3 items need attention today',
        createdAt: new Date().toISOString(),
      },
    ]
    emitEvent('status', 'live-main', {
      status: { state: 'done', app: 'claude' },
      status_ms: 120,
      turn: 2,
    })
    const mainRunRes = await runPromise
    expect(mainRunRes.status).toBe('ok')
    expect(mainRunRes.silent).toBe(false)

    // Wait well past wakeBatchWindowMs (15ms) and flush -> STILL only 1 terminal.send (ZERO self-wake!)
    await wiring.runtime.flushPendingWakes(noRepoProj.slug)
    await Bun.sleep(60)
    expect(core.calls.filter((c) => c.method === 'terminal.send')).toHaveLength(
      1,
    )
    expect(wiring.runtime.listPendingMainUpdates(noRepoProj.slug)).toHaveLength(
      0,
    )
    expect(notifications.length).toBeGreaterThanOrEqual(1)

    // 3. Repo project `target: 'thread'` with notifyMain: false vs notifyMain: true
    const repoProj = await wiring.runtime.createProject({
      name: 'Repo Project',
      repos: [
        { id: 'r1', path: repoDir, machine: null, defaultBranch: 'main' },
      ],
    })
    await wiring.runtime.updateProject(repoProj.slug, {
      mainTerminalAddress: 'live-main',
    })

    // 3a. Default notifyMain: false -> notifies human + pendingMainUpdates, 0 Main wakes!
    const silentNotifyRtn = (await wiring.dispatchLocalRequest({
      method: 'routines',
      action: 'upsert',
      projectSlug: repoProj.slug,
      routine: {
        name: 'Silent Watch',
        prompt: 'Check deps',
        enabled: true,
        trigger: { kind: 'cron', expression: '0 10 * * *' },
        target: 'thread',
        notifyMain: false,
      },
    })) as { id: string }

    const runSilent = wiring.dispatchLocalRequest({
      method: 'routines',
      action: 'runNow',
      projectSlug: repoProj.slug,
      routineId: silentNotifyRtn.id,
    }) as Promise<{ status: string; silent: boolean; threadId?: string }>

    await waitFor(
      () => [...core.terminals.keys()].some((k) => k !== 'live-main'),
      2_000,
      'thread routine spawned',
    )
    const worker1 = [...core.terminals.keys()].find((k) => k !== 'live-main')!
    emitEvent('created', worker1, core.terminals.get(worker1)!)
    emitEvent('status', worker1, {
      status: { state: 'working', app: 'claude' },
      status_ms: 200,
    })
    emitEvent('status', worker1, {
      status: { state: 'done', app: 'claude', msg: '2 outdated packages' },
      status_ms: 250,
      turn: 1,
    })
    const resSilent = await runSilent
    expect(resSilent.status).toBe('ok')
    await wiring.runtime.reconcileNow()
    await wiring.runtime.flushPendingWakes(repoProj.slug)
    await Bun.sleep(50)
    // STILL only 1 terminal.send (from zero-repo test above!) -> 0 Main wakes!
    expect(core.calls.filter((c) => c.method === 'terminal.send')).toHaveLength(
      1,
    )
    const repoPending = wiring.runtime.listPendingMainUpdates(repoProj.slug)
    expect(repoPending).toHaveLength(1)
    expect(repoPending[0]!.kind).toBe('routine')
    expect(repoPending[0]!.summary).toContain('2 outdated packages')

    // 3b. notifyMain: true -> wakes Main ONCE (strictly deduplicated against reconciler!)
    const wakeRtn = (await wiring.dispatchLocalRequest({
      method: 'routines',
      action: 'upsert',
      projectSlug: repoProj.slug,
      routine: {
        name: 'Urgent Audit',
        prompt: 'Check security',
        enabled: true,
        trigger: { kind: 'cron', expression: '0 11 * * *' },
        target: 'thread',
        notifyMain: true,
      },
    })) as { id: string }

    const runWake = wiring.dispatchLocalRequest({
      method: 'routines',
      action: 'runNow',
      projectSlug: repoProj.slug,
      routineId: wakeRtn.id,
    }) as Promise<{ status: string; threadId?: string }>

    await waitFor(() => core.terminals.size === 3, 2_000, 'worker2 spawned')
    const worker2 = [...core.terminals.keys()].find(
      (k) => k !== 'live-main' && k !== worker1,
    )!
    emitEvent('created', worker2, core.terminals.get(worker2)!)
    emitEvent('status', worker2, {
      status: { state: 'working', app: 'claude' },
      status_ms: 300,
    })
    emitEvent('status', worker2, {
      status: { state: 'done', app: 'claude', msg: 'CVE found in dep' },
      status_ms: 350,
      turn: 1,
    })
    const resWake = await runWake
    expect(resWake.status).toBe('ok')
    await wiring.runtime.reconcileNow()
    await wiring.runtime.flushPendingWakes(repoProj.slug)
    await Bun.sleep(50)

    const mainSendsAfterWake = core.calls.filter(
      (c) => c.method === 'terminal.send',
    )
    expect(mainSendsAfterWake).toHaveLength(2) // Exactly 1 new Main wake (ZERO double wake!)
    expect(String(mainSendsAfterWake[1]?.params?.text ?? '')).toContain(
      'CVE found in dep',
    )

    // 3c. Silent `(no output)` thread routine stays genuinely silent (0 notifications, 0 pending, 0 Main wakes!)
    const notifCountBefore = notifications.length
    const pendingCountBefore = wiring.runtime.listPendingMainUpdates(
      repoProj.slug,
    ).length
    const quietRtn = (await wiring.dispatchLocalRequest({
      method: 'routines',
      action: 'upsert',
      projectSlug: repoProj.slug,
      routine: {
        name: 'Quiet Poller',
        prompt: 'Check alerts',
        enabled: true,
        trigger: { kind: 'cron', expression: '0 12 * * *' },
        target: 'thread',
        notifyMain: true,
      },
    })) as { id: string }

    const runQuiet = wiring.dispatchLocalRequest({
      method: 'routines',
      action: 'runNow',
      projectSlug: repoProj.slug,
      routineId: quietRtn.id,
    }) as Promise<{ status: string; silent: boolean }>

    await waitFor(() => core.terminals.size === 4, 2_000, 'worker3 spawned')
    const worker3 = [...core.terminals.keys()].find(
      (k) => k !== 'live-main' && k !== worker1 && k !== worker2,
    )!
    emitEvent('created', worker3, core.terminals.get(worker3)!)
    emitEvent('status', worker3, {
      status: { state: 'working', app: 'claude' },
      status_ms: 400,
    })
    emitEvent('status', worker3, {
      status: { state: 'done', app: 'claude', msg: '(no output)' },
      status_ms: 450,
      turn: 1,
    })
    const resQuiet = await runQuiet
    expect(resQuiet.status).toBe('no_output')
    expect(resQuiet.silent).toBe(true)
    await wiring.runtime.reconcileNow()
    await wiring.runtime.flushPendingWakes(repoProj.slug)
    await Bun.sleep(50)

    expect(core.calls.filter((c) => c.method === 'terminal.send')).toHaveLength(
      2,
    )
    expect(notifications.length).toBe(notifCountBefore)
    expect(wiring.runtime.listPendingMainUpdates(repoProj.slug)).toHaveLength(
      pendingCountBefore,
    )
  })
})
