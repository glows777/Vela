import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  formatStartupBlockedMessage,
  HerdrAgentStartupBlockedError,
} from '../../src/main/herdr/screen-state/index.ts'
import { deliverManagedTerminalText } from '../../src/main/herdr/terminal-lifecycle/index.ts'
import { GitWorktreeService } from '../../src/main/herdr/worktree-service.ts'
import { setMainLocale } from '../../src/main/i18n.ts'
import { ProjectMemoryService } from '../../src/main/projects/memory-service.ts'
import { ProjectOrchestrator } from '../../src/main/projects/orchestrator.ts'
import { ProjectRpcAuthService } from '../../src/main/projects/rpc-auth.ts'
import type {
  ProjectRuntimeEvent,
  ProjectRuntimeHerdrHost,
} from '../../src/main/projects/runtime-helpers.ts'
import { ProjectSleepPolicy } from '../../src/main/projects/sleep-policy.ts'
import { ProjectStore } from '../../src/main/projects/store.ts'
import { ProjectV3Harness } from '../../src/main/projects/v3-harness.ts'
import type {
  WakeTimerDriver,
  WakeTimerHandle,
} from '../../src/main/projects/wake-scheduler.ts'
import { findRetryableHumanPrompt } from '../../src/renderer/projects/project-turn-status-bar.tsx'
import type {
  HerdrSleepState,
  HerdrSnapshot,
  HerdrTerminal,
} from '../../src/shared/herdr.ts'
import {
  PROJECT_LABEL_KEY,
  PROJECT_ROLE_LABEL_KEY,
  PROJECT_THREAD_LABEL_KEY,
  type ProjectMessage,
  type ProjectTurnStatus,
} from '../../src/shared/projects.ts'

const AGY_FOLDER_TRUST_SCREEN =
  "  Do you trust the files in this folder?\n\n  /Users/dev/.vela/herdr-worktrees/repo-t1p3\n\n  > 1. Trust folder\n    2. Trust parent folder (/Users/dev/.vela/herdr-worktrees)\n    3. Don't trust\n\n  Enter to confirm · Esc to cancel"

const AGY_BOOTING_SCREEN = '  Antigravity CLI v1.6.6\n  Loading workspace...'

const AGY_READY_SCREEN =
  '  Antigravity CLI v1.6.6\n────────────────────────────────────────────────────────\n> Type your message or @path/to/file\n────────────────────────────────────────────────────────\n  ? for shortcuts'

const CODEX_SIGN_IN_SCREEN =
  '  Welcome to Codex\n  Sign in with ChatGPT\n  > 1. Sign in with ChatGPT\n    2. Provide your own API key\n  Press Enter to continue'

const CODEX_DRAFT_SCREEN =
  '  OpenAI Codex\n› continue with the review\n  100% context left · ? for shortcuts'

const CODEX_READY_SCREEN =
  '  OpenAI Codex\n› Ask Codex to do anything\n  100% context left · ? for shortcuts'

const AGY_MODEL_PICKER_SCREEN =
  '  Select Model\n  > 1. Gemini Pro\n    2. Gemini Flash\n  esc Go Back'

class FakeClockAndTimers {
  nowMs = 1_700_000_000_000
  private nextId = 1
  private readonly scheduled = new Map<
    number,
    { dueAt: number; fn: () => void }
  >()

  readonly now = () => this.nowMs

  readonly driver: WakeTimerDriver = {
    setTimeout: (fn, delayMs) => {
      const id = this.nextId++
      this.scheduled.set(id, {
        dueAt: this.nowMs + Math.max(0, delayMs),
        fn,
      })
      return id as unknown as WakeTimerHandle
    },
    clearTimeout: (handle) => {
      this.scheduled.delete(handle as unknown as number)
    },
  }

  activeCount(): number {
    return this.scheduled.size
  }

  async advanceBy(ms: number): Promise<void> {
    const target = this.nowMs + ms
    while (true) {
      let earliestId: number | null = null
      let earliestDue = Infinity
      for (const [id, entry] of this.scheduled) {
        if (entry.dueAt <= target && entry.dueAt < earliestDue) {
          earliestDue = entry.dueAt
          earliestId = id
        }
      }
      if (earliestId === null) break
      const entry = this.scheduled.get(earliestId)!
      this.scheduled.delete(earliestId)
      this.nowMs = entry.dueAt
      entry.fn()
      await flushAsync()
    }
    this.nowMs = target
    await flushAsync()
  }
}

async function flushAsync(ticks = 4): Promise<void> {
  for (let i = 0; i < ticks; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

async function waitUntil(
  predicate: () => boolean,
  label: string,
  timeoutMs = 2_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  if (!predicate()) throw new Error(`Timed out waiting for: ${label}`)
}

const cleanupPaths: string[] = []
const cleanupCallbacks: Array<() => Promise<void> | void> = []

afterEach(async () => {
  setMainLocale('en')
  while (cleanupCallbacks.length > 0) {
    await cleanupCallbacks.pop()!()
  }
  while (cleanupPaths.length > 0) {
    rmSync(cleanupPaths.pop()!, { recursive: true, force: true })
  }
})

type ReadScreenResult = {
  terminal: string
  text: string
  lines: number
  cols: number
}

type ReadScreenInterceptor = (
  addr: string,
  next: () => Promise<ReadScreenResult>,
) => Promise<ReadScreenResult>

type MakeTermInput = {
  address: string
  engine: string
  slug: string
  role: 'main' | 'thread'
  threadId?: string
  state?: 'live' | 'finished'
  statusState?: 'idle' | 'working' | 'blocked' | 'done' | 'error'
  turn?: number
}

async function createFixture(opts?: {
  pollIntervalMs?: number
  timeoutMs?: number
}) {
  const dir = mkdtempSync(join(tmpdir(), 'vela-blocked-recovery-'))
  cleanupPaths.push(dir)
  const home = join(dir, 'home')
  const agentDir = join(dir, 'vela')

  const clock = new FakeClockAndTimers()
  const store = new ProjectStore({ agentDir, now: clock.now })
  const memoryService = new ProjectMemoryService({ store, now: clock.now })
  const rpcAuth = new ProjectRpcAuthService({ agentDir, now: clock.now })
  const worktreeService = new GitWorktreeService({ home })

  const terminals = new Map<string, HerdrTerminal>()
  const screens = new Map<string, string>()
  const sleepingMap: Record<string, HerdrSleepState> = {}
  const sent: Array<{ terminal: string; text: string; force?: boolean }> = []
  const keysCalls: Array<{ terminal: string; keys: string[] }> = []
  const putCalls: Array<{ terminal: string; name: string }> = []
  const events: ProjectRuntimeEvent[] = []
  const turnStatuses: ProjectTurnStatus[] = []
  const backgroundErrors: unknown[] = []
  const listeners = new Set<(snap: HerdrSnapshot) => void>()
  let sendErrorOnce: unknown = null
  let readScreenInterceptor: ReadScreenInterceptor | null = null
  let idSeq = 1
  let disposed = false

  const baseSnapshot: Omit<HerdrSnapshot, 'terminals' | 'sleeping'> = {
    connection: 'connected',
    socketPath: '/tmp/blocked-recovery-hc.sock',
    version: '0.1.24',
    coreName: 'local',
    features: [],
    machines: [],
    docs: {},
    templates: [],
    herdrAppAvailable: false,
    sessionTitles: {},
  }
  const buildSnapshot = (): HerdrSnapshot => ({
    ...baseSnapshot,
    terminals: [...terminals.values()],
    ...(Object.keys(sleepingMap).length > 0 ? { sleeping: sleepingMap } : {}),
  })

  const makeTerm = (input: MakeTermInput): HerdrTerminal => {
    const labels: Record<string, string> = {
      [PROJECT_LABEL_KEY]: input.slug,
      [PROJECT_ROLE_LABEL_KEY]: input.role,
    }
    if (input.role === 'thread' && input.threadId) {
      labels[PROJECT_THREAD_LABEL_KEY] = input.threadId
    }
    const term: HerdrTerminal = {
      address: input.address,
      machine: null,
      tab: '1',
      pane: input.address,
      name: `${input.slug}-${input.role}`,
      cwd: home,
      argv: [input.engine],
      state: input.state ?? 'live',
      engine: input.engine,
      exit_code: input.state === 'finished' ? 0 : null,
      signal: null,
      reason: input.state === 'finished' ? 'exited' : null,
      foreground: input.engine,
      status: { state: input.statusState ?? 'idle', msg: '' },
      turn: input.turn ?? 0,
      created_at: new Date(clock.nowMs).toISOString(),
      labels,
    }
    terminals.set(term.address, term)
    return term
  }

  // Use a real class method for `readScreen` (matching `HerdrClient`) so any detached-method `this` loss fails fast.
  class TestHerdrClient {
    private readonly screenMap = screens
    getSnapshot() {
      return buildSnapshot()
    }
    async get(addr: string) {
      return terminals.get(addr) ?? null
    }
    async run(): Promise<never> {
      throw new Error('Unexpected run')
    }
    async send(addr: string, text: string, sendOpts?: { force?: boolean }) {
      if (sendErrorOnce !== null) {
        const err = sendErrorOnce
        sendErrorOnce = null
        throw err
      }
      sent.push({ terminal: addr, text, force: sendOpts?.force })
      const term = terminals.get(addr)
      if (term) {
        term.status = { state: 'working', msg: '' }
      }
      return {
        terminal: addr,
        turn: term?.turn ?? 0,
        started: true,
        status: 'working',
      }
    }
    async readScreen(addr: string) {
      const next = async () => ({
        terminal: addr,
        text: this.screenMap.get(addr) ?? '',
        lines: 24,
        cols: 100,
      })
      return readScreenInterceptor
        ? await readScreenInterceptor(addr, next)
        : await next()
    }
    async keys(addr: string, keys: string[]) {
      keysCalls.push({ terminal: addr, keys })
      return { terminal: addr, ok: true }
    }
    async put(addr: string, name: string) {
      putCalls.push({ terminal: addr, name })
      return {
        terminal: addr,
        path: `/tmp/uploads/${putCalls.length}-${name}`,
        bytes: 4,
      }
    }
    async label() {
      return { terminal: '', labels: {} }
    }
  }

  const herdr: ProjectRuntimeHerdrHost = {
    terminalLifecycle: {
      deliverText: (input) =>
        deliverManagedTerminalText({ ...input, retryDelaysMs: [] }),
    } as never,
    client: new TestHerdrClient(),
    worktreeService,
    subscribeSnapshot: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }

  const sleepPolicy = new ProjectSleepPolicy({
    store,
    herdrClient: herdr.client,
    now: clock.now,
  })
  const orchestrator = new ProjectOrchestrator({
    store,
    launcher: {
      launchMain: async () => {
        throw new Error('unused')
      },
      spawnThread: async () => {
        throw new Error('unused')
      },
      adoptTerminal: async () => {
        throw new Error('unused')
      },
    } as never,
    herdrClient: herdr.client,
    sleepPolicy,
    now: clock.now,
  })

  const harness = new ProjectV3Harness({
    store,
    memoryService,
    rpcAuth,
    herdr,
    sleepPolicy,
    getOrchestrator: () => orchestrator,
    mintAndFlushToken: async () => 'tok_test',
    getRemoteApiBaseUrl: () => null,
    isDisposed: () => disposed,
    emit: (ev) => {
      events.push(ev)
      if (ev.type === 'project_turn_state_changed') {
        turnStatuses.push(ev.status)
      }
    },
    reportBackgroundError: (cause) => backgroundErrors.push(cause),
    idGenerator: () => `id${idSeq++}`,
    now: clock.now,
    launchMain: async () => {
      throw new Error('unexpected launchMain')
    },
    spawnThread: async () => {
      throw new Error('unexpected spawnThread')
    },
    proposeThreads: async () => {
      throw new Error('unexpected proposeThreads')
    },
    resolveThread: async () => {
      throw new Error('unexpected resolveThread')
    },
    v3Options: {
      mcpServer: { enabled: false },
      wakeScheduler: {
        timers: clock.driver,
        unstartedWakeGraceMs: 0,
      },
      blockedWakeRecovery: {
        pollIntervalMs: opts?.pollIntervalMs ?? 1_000,
        timeoutMs: opts?.timeoutMs ?? 60_000,
        timers: clock.driver,
      },
    },
  })

  const emitSnapshot = () => {
    const snap = buildSnapshot()
    for (const listener of listeners) listener(snap)
    harness.observeSnapshot(snap)
  }

  cleanupCallbacks.push(async () => {
    disposed = true
    await harness.dispose()
    sleepPolicy.dispose()
  })

  return {
    clock,
    store,
    sleepPolicy,
    harness,
    events,
    turnStatuses,
    backgroundErrors,
    sent,
    keysCalls,
    putCalls,
    screens,
    terminals,
    sleepingMap,
    setSendErrorOnce: (err) => {
      sendErrorOnce = err
    },
    setReadScreenInterceptor: (fn) => {
      readScreenInterceptor = fn
    },
    emitSnapshot,
    makeTerm,
  }
}

async function seedProjectWithMainAndThread(
  fx: Awaited<ReturnType<typeof createFixture>>,
  slug = 'demo',
) {
  const project = await fx.store.createProject({
    name: 'Demo',
    slug,
    repos: [],
  })
  fx.makeTerm({
    address: 't1p1',
    engine: 'codex',
    slug: project.slug,
    role: 'main',
    statusState: 'idle',
  })
  await fx.store.updateProject(project.slug, {
    mainTerminalAddress: 't1p1',
  })
  const threadId = 'thr_7a3a900922dd'
  fx.makeTerm({
    address: 't1p3',
    engine: 'agy',
    slug: project.slug,
    role: 'thread',
    threadId,
    statusState: 'idle',
  })
  await fx.store.upsertThread(project.slug, {
    id: threadId,
    title: 'Fix folder trust',
    status: 'working',
    origin: 'main_spawn',
    engine: 'agy',
    machine: null,
    terminalAddress: 't1p3',
    pinned: false,
    createdAt: fx.clock.nowMs,
    updatedAt: fx.clock.nowMs,
  })
  return { slug: project.slug, threadId }
}

describe('BlockedWakeRecoveryManager & ProjectV3Harness auto-recovery', () => {
  test('recovers blocked initial thread relay wake after human confirms folder trust in Terminal (never sends confirmation keys, clears Turn failed)', async () => {
    const fx = await createFixture()
    const { slug, threadId } = await seedProjectWithMainAndThread(fx)
    fx.screens.set('t1p3', AGY_FOLDER_TRUST_SCREEN)

    await fx.harness.wakeScheduler.enqueueRelayWake({
      projectSlug: slug,
      threadId,
      messageId: 'msg_brief_0',
      content: 'Coordinator brief: implement worktree trust fix.',
      timestamp: fx.clock.nowMs,
    })
    await flushAsync()

    expect(fx.sent).toHaveLength(0)
    expect(fx.keysCalls).toHaveLength(0)
    expect(fx.harness.blockedWakeRecovery.pendingCount()).toBe(1)
    expect(fx.harness.blockedWakeRecovery.pendingTimerCount()).toBe(1)
    expect(
      fx.harness.wakeScheduler.getTurnStatus(slug, {
        role: 'thread',
        threadId,
      })?.phase,
    ).toBe('error')

    // Still showing Trust dialog -> stays stashed, 0 sends, 0 keys.
    await fx.clock.advanceBy(2_000)
    expect(fx.sent).toHaveLength(0)
    expect(fx.keysCalls).toHaveLength(0)
    expect(fx.harness.blockedWakeRecovery.pendingCount()).toBe(1)

    // User clicks Trust; CLI is briefly booting without composer -> waits safely.
    fx.screens.set('t1p3', AGY_BOOTING_SCREEN)
    await fx.clock.advanceBy(1_000)
    expect(fx.sent).toHaveLength(0)
    expect(fx.harness.blockedWakeRecovery.pendingCount()).toBe(1)

    // Composer is ready & empty -> clears Turn failed (error -> waking -> working) and delivers original brief once.
    fx.screens.set('t1p3', AGY_READY_SCREEN)
    await fx.clock.advanceBy(1_000)
    await waitUntil(() => fx.sent.length === 1, 'recovered thread wake sent')

    expect(fx.sent).toHaveLength(1)
    expect(fx.sent[0]!.terminal).toBe('t1p3')
    expect(fx.sent[0]!.text).toContain(
      'Coordinator brief: implement worktree trust fix.',
    )
    expect(fx.keysCalls).toHaveLength(0)
    expect(fx.harness.blockedWakeRecovery.pendingCount()).toBe(0)
    expect(fx.harness.blockedWakeRecovery.pendingTimerCount()).toBe(0)
    expect(fx.clock.activeCount()).toBe(0)

    const threadPhases = fx.turnStatuses
      .filter((s) => s.target === threadId)
      .map((s) => s.phase)
    expect(threadPhases).toEqual(['waking', 'error', 'waking', 'working'])
    expect(
      fx.harness.wakeScheduler.getTurnStatus(slug, {
        role: 'thread',
        threadId,
      })?.phase,
    ).toBe('working')
  })

  test('recovers Main Coordinator wake blocked on Codex sign-in immediately on blocked->idle snapshot and preserves uploaded attachments without double-upload', async () => {
    const fx = await createFixture()
    const { slug } = await seedProjectWithMainAndThread(fx)
    fx.terminals.get('t1p1')!.status = { state: 'blocked', msg: '' }
    fx.screens.set('t1p1', CODEX_SIGN_IN_SCREEN)

    await fx.harness.wakeScheduler.enqueueUserMessageWake({
      projectSlug: slug,
      target: { role: 'coordinator' },
      messageId: 'msg_main_1',
      content: 'Review the attached screenshot.',
      attachments: [
        {
          name: 'diag.png',
          mimeType: 'image/png',
          dataBase64: Buffer.from('png!').toString('base64'),
        },
      ],
      timestamp: fx.clock.nowMs,
    })
    await flushAsync()

    expect(fx.sent).toHaveLength(0)
    expect(fx.putCalls).toHaveLength(1)
    expect(fx.harness.blockedWakeRecovery.pendingCount()).toBe(1)
    expect(
      fx.harness.wakeScheduler.getTurnStatus(slug, { role: 'coordinator' })
        ?.phase,
    ).toBe('error')

    // User finishes Codex sign-in but is actively typing a draft in Terminal -> waits without clobbering draft.
    fx.clock.nowMs += 300
    fx.terminals.get('t1p1')!.status = { state: 'idle', msg: '' }
    fx.screens.set('t1p1', CODEX_DRAFT_SCREEN)
    fx.emitSnapshot()
    await flushAsync()
    expect(fx.sent).toHaveLength(0)
    expect(fx.harness.blockedWakeRecovery.pendingCount()).toBe(1)

    // Draft clears and composer shows empty placeholder -> recovers immediately on next poll.
    fx.screens.set('t1p1', CODEX_READY_SCREEN)
    await fx.clock.advanceBy(1_000)
    await waitUntil(() => fx.sent.length === 1, 'recovered main wake sent')

    expect(fx.sent).toHaveLength(1)
    expect(fx.sent[0]!.terminal).toBe('t1p1')
    expect(fx.sent[0]!.text).toContain('Review the attached screenshot.')
    expect(fx.sent[0]!.text).toContain(
      'attached_files:\n/tmp/uploads/1-diag.png',
    )
    // Attachment was uploaded once before block and is NOT re-uploaded on recovery.
    expect(fx.putCalls).toHaveLength(1)
    expect(fx.harness.blockedWakeRecovery.pendingCount()).toBe(0)
    expect(fx.harness.blockedWakeRecovery.pendingTimerCount()).toBe(0)
    expect(
      fx.harness.wakeScheduler.getTurnStatus(slug, { role: 'coordinator' })
        ?.phase,
    ).toBe('working')
  })

  test('stashes regular wake when terminal.status is already blocked on folder_trust, while ignoring non-startup pickers', async () => {
    const fx = await createFixture()
    const { slug, threadId } = await seedProjectWithMainAndThread(fx)
    fx.terminals.get('t1p3')!.status = { state: 'blocked', msg: '' }
    fx.screens.set('t1p3', AGY_FOLDER_TRUST_SCREEN)
    fx.setSendErrorOnce(
      Object.assign(new Error('Terminal is blocked on confirmation'), {
        kind: 'blocked',
        code: 'blocked',
      }),
    )

    await fx.harness.wakeScheduler.enqueueUserMessageWake({
      projectSlug: slug,
      target: { role: 'thread', threadId },
      messageId: 'msg_regular_1',
      content: 'Regular wake while trust dialog stays open.',
      timestamp: fx.clock.nowMs,
    })
    await flushAsync()

    expect(fx.sent).toHaveLength(0)
    expect(fx.harness.blockedWakeRecovery.pendingCount()).toBe(1)

    fx.terminals.get('t1p3')!.status = { state: 'idle', msg: '' }
    fx.screens.set('t1p3', AGY_READY_SCREEN)
    await fx.clock.advanceBy(1_000)
    await waitUntil(
      () => fx.sent.length === 1,
      'regular blocked wake recovered',
    )

    expect(fx.sent).toHaveLength(1)
    expect(fx.sent[0]!.text).toContain(
      'Regular wake while trust dialog stays open.',
    )

    // Non-startup model picker returning kind: 'blocked' must NOT arm blocked-wake recovery.
    await fx.harness.wakeScheduler.recordToolTurnClose(
      slug,
      { role: 'thread', threadId },
      { kind: 'no_reply_needed', reason: 'nothing_to_add' },
    )
    fx.terminals.get('t1p3')!.status = { state: 'blocked', msg: '' }
    fx.screens.set('t1p3', AGY_MODEL_PICKER_SCREEN)
    fx.setSendErrorOnce(
      Object.assign(new Error('Terminal is blocked on picker'), {
        kind: 'blocked',
        code: 'blocked',
      }),
    )

    await fx.harness.wakeScheduler.enqueueUserMessageWake({
      projectSlug: slug,
      target: { role: 'thread', threadId },
      messageId: 'msg_picker_1',
      content: 'Should not stash for model picker.',
      timestamp: fx.clock.nowMs,
    })
    await flushAsync()

    expect(fx.harness.blockedWakeRecovery.pendingCount()).toBe(0)
    expect(fx.harness.blockedWakeRecovery.pendingTimerCount()).toBe(0)
    expect(
      fx.harness.wakeScheduler.getTurnStatus(slug, {
        role: 'thread',
        threadId,
      })?.reason,
    ).toBe('user_message')
  })

  test('coalesces multiple blocked wakes in order, deduplicates messageId, and preserves original timeout ceiling', async () => {
    const fx = await createFixture({ pollIntervalMs: 1_000, timeoutMs: 5_000 })
    const { slug, threadId } = await seedProjectWithMainAndThread(fx)
    fx.screens.set('t1p3', AGY_FOLDER_TRUST_SCREEN)
    const enqueueCoalesced = async (firstId: string, secondId: string) => {
      await fx.harness.wakeScheduler.enqueueRelayWake({
        projectSlug: slug,
        threadId,
        messageId: firstId,
        content: 'First blocked brief',
        timestamp: fx.clock.nowMs,
      })
      await fx.clock.advanceBy(2_000)
      for (const content of [
        'Second blocked note',
        'Second blocked note duplicate',
      ]) {
        await fx.harness.wakeScheduler.enqueueUserMessageWake({
          projectSlug: slug,
          target: { role: 'thread', threadId },
          messageId: secondId,
          content,
          timestamp: fx.clock.nowMs,
        })
      }
      await flushAsync()
    }

    await enqueueCoalesced('msg_1', 'msg_2')
    expect(fx.harness.blockedWakeRecovery.pendingCount()).toBe(1)

    // Advancing past original 5s timeout (3s more after 2s elapsed) expires cleanly — coalescing did NOT extend blockedAt.
    await fx.clock.advanceBy(3_000)
    expect(fx.sent).toHaveLength(0)
    expect(fx.harness.blockedWakeRecovery.pendingCount()).toBe(0)
    expect(fx.harness.blockedWakeRecovery.pendingTimerCount()).toBe(0)

    // Coalesce again and verify both items recover in order within the ceiling.
    await enqueueCoalesced('msg_a', 'msg_b')

    // Still within 5s from original block -> recovers with both items in order.
    fx.screens.set('t1p3', AGY_READY_SCREEN)
    await fx.clock.advanceBy(1_000)
    await waitUntil(() => fx.sent.length === 1, 'coalesced wake recovered')

    expect(fx.sent).toHaveLength(1)
    expect(fx.sent[0]!.text).toContain('First blocked brief')
    expect(fx.sent[0]!.text).toContain('Second blocked note')
    expect(fx.sent[0]!.text).not.toContain('Second blocked note duplicate')
  })

  test('guards against interleaved terminal replacement during suspended checkEntry and in-flight resolve/clearThreadState races', async () => {
    const fx = await createFixture({ pollIntervalMs: 1_000, timeoutMs: 30_000 })
    const { slug, threadId } = await seedProjectWithMainAndThread(fx)

    // Case A: E1 (t1p1) suspends inside readScreen -> Main replaced by t1p2 with new blocked E2 -> E1 rejects terminal_not_found -> E2 must survive and recover.
    fx.screens.set('t1p1', CODEX_SIGN_IN_SCREEN)
    await fx.harness.wakeScheduler.enqueueUserMessageWake({
      projectSlug: slug,
      target: { role: 'coordinator' },
      messageId: 'msg_e1',
      content: 'Blocked on t1p1',
      timestamp: fx.clock.nowMs,
    })
    await flushAsync()
    expect(fx.harness.blockedWakeRecovery.pendingCount()).toBe(1)

    let releaseStaleRead!: () => void
    let staleReadStarted = false
    fx.setReadScreenInterceptor(async (addr, next) => {
      if (addr === 't1p1') {
        staleReadStarted = true
        await new Promise<void>((resolve) => {
          releaseStaleRead = resolve
        })
        throw Object.assign(new Error('terminal_not_found'), {
          kind: 'not_found',
        })
      }
      return await next()
    })

    // Fire E1's poll timer; E1 suspends inside readScreen('t1p1').
    await fx.clock.advanceBy(1_000)
    await waitUntil(() => staleReadStarted, 'stale E1 readScreen suspended')

    // Replace Main with t1p2, stash new blocked E2 on t1p2 under the exact same key.
    fx.terminals.delete('t1p1')
    fx.makeTerm({
      address: 't1p2',
      engine: 'codex',
      slug,
      role: 'main',
      statusState: 'idle',
    })
    await fx.store.updateProject(slug, { mainTerminalAddress: 't1p2' })
    await fx.harness.onMainSessionChanged(slug)
    fx.screens.set('t1p2', CODEX_SIGN_IN_SCREEN)
    await fx.harness.wakeScheduler.enqueueUserMessageWake({
      projectSlug: slug,
      target: { role: 'coordinator' },
      messageId: 'msg_e2',
      content: 'Blocked on replacement t1p2',
      timestamp: fx.clock.nowMs,
    })
    await flushAsync()
    expect(fx.harness.blockedWakeRecovery.pendingCount()).toBe(1)

    // Now E1's stale readScreen('t1p1') rejects with terminal_not_found -> MUST NOT delete E2!
    releaseStaleRead()
    await flushAsync()
    fx.setReadScreenInterceptor(null)
    expect(fx.harness.blockedWakeRecovery.pendingCount()).toBe(1)
    expect(fx.harness.blockedWakeRecovery.pendingTimerCount()).toBe(1)

    // Confirm sign-in on t1p2 -> E2 recovers cleanly.
    fx.screens.set('t1p2', CODEX_READY_SCREEN)
    await fx.clock.advanceBy(1_000)
    await waitUntil(() => fx.sent.length === 1, 'replacement E2 recovered')
    expect(fx.sent[0]!.terminal).toBe('t1p2')
    expect(fx.sent[0]!.text).toContain('Blocked on replacement t1p2')
    expect(fx.harness.blockedWakeRecovery.pendingCount()).toBe(0)

    // Case B: Thread wake is in flight inside readScreen -> user resolves thread (status: 'done' + clearThreadState) -> wake fails blocked -> MUST NOT arm recovery or deliver to done thread.
    fx.screens.set('t1p3', AGY_FOLDER_TRUST_SCREEN)
    let releaseBlockedDelivery!: () => void
    let deliveryReadStarted = false
    fx.setReadScreenInterceptor(async (addr, next) => {
      if (addr === 't1p3' && !deliveryReadStarted) {
        deliveryReadStarted = true
        await new Promise<void>((resolve) => {
          releaseBlockedDelivery = resolve
        })
      }
      return await next()
    })

    const wakePromise = fx.harness.wakeScheduler.enqueueRelayWake({
      projectSlug: slug,
      threadId,
      messageId: 'msg_race_resolve',
      content: 'Must never resurrect after resolve',
      timestamp: fx.clock.nowMs,
    })
    await waitUntil(
      () => deliveryReadStarted,
      'in-flight thread delivery started',
    )

    // Simulate resolveThread while delivery is still suspended.
    const existingThread = (await fx.store.listThreads(slug)).find(
      (t) => t.id === threadId,
    )!
    await fx.store.upsertThread(slug, { ...existingThread, status: 'done' })
    await fx.harness.clearThreadState(slug, threadId)

    releaseBlockedDelivery()
    await wakePromise
    await flushAsync()
    fx.setReadScreenInterceptor(null)

    expect(fx.harness.blockedWakeRecovery.pendingCount()).toBe(0)
    expect(fx.harness.blockedWakeRecovery.pendingTimerCount()).toBe(0)

    // Even if Trust is later approved in Terminal, resolved thread receives 0 wakes.
    fx.screens.set('t1p3', AGY_READY_SCREEN)
    await fx.clock.advanceBy(2_000)
    expect(fx.sent).toHaveLength(1)
  })

  test('enforces strict at-most-once recovery if the recovered wake hits a second startup block', async () => {
    const fx = await createFixture()
    const { slug, threadId } = await seedProjectWithMainAndThread(fx)
    fx.screens.set('t1p3', AGY_FOLDER_TRUST_SCREEN)

    await fx.harness.wakeScheduler.enqueueRelayWake({
      projectSlug: slug,
      threadId,
      messageId: 'msg_once',
      content: 'Deliver at most once.',
      timestamp: fx.clock.nowMs,
    })
    await flushAsync()
    expect(fx.harness.blockedWakeRecovery.pendingCount()).toBe(1)

    // Screen becomes ready, recovery pops & dispatches, but send fails again with HerdrAgentStartupBlockedError.
    fx.screens.set('t1p3', AGY_READY_SCREEN)
    fx.setSendErrorOnce(
      new HerdrAgentStartupBlockedError({
        engine: 'agy',
        dialogKind: 'credential',
      }),
    )
    await fx.clock.advanceBy(1_000)
    await waitUntil(
      () => fx.harness.blockedWakeRecovery.pendingCount() === 0,
      'at-most-once recovery disarmed',
    )

    expect(fx.sent).toHaveLength(0)
    expect(fx.harness.blockedWakeRecovery.pendingCount()).toBe(0)
    expect(fx.harness.blockedWakeRecovery.pendingTimerCount()).toBe(0)
    expect(fx.clock.activeCount()).toBe(0)

    // Advancing further never retries again.
    await fx.clock.advanceBy(10_000)
    expect(fx.sent).toHaveLength(0)
  })

  test('excludes routine wakes and cleans up cleanly on exit, sleep, replace, newer delivery, MCP close, clear, timeout, and dispose', async () => {
    const fx = await createFixture({ pollIntervalMs: 1_000, timeoutMs: 3_000 })
    const { slug, threadId } = await seedProjectWithMainAndThread(fx)
    fx.screens.set('t1p3', AGY_FOLDER_TRUST_SCREEN)
    fx.screens.set('t1p1', CODEX_SIGN_IN_SCREEN)

    // 1. Routine wake must NOT be stashed on startup block.
    const routine = await fx.harness.dispatchRoutineWake({
      projectSlug: slug,
      target: 'thread',
      threadId,
      routineId: 'rtn_1',
      prompt: 'Routine check',
    })
    await expect(routine.promise).rejects.toThrow()
    expect(fx.harness.blockedWakeRecovery.pendingCount()).toBe(0)

    // Helper to stash a thread wake on t1p3.
    const expectCleared = () => {
      expect(fx.harness.blockedWakeRecovery.pendingCount()).toBe(0)
      expect(fx.harness.blockedWakeRecovery.pendingTimerCount()).toBe(0)
    }
    const stashThread = async (id: string) => {
      fx.terminals.get('t1p3')!.state = 'live'
      fx.terminals.get('t1p3')!.status = { state: 'idle', msg: '' }
      fx.screens.set('t1p3', AGY_FOLDER_TRUST_SCREEN)
      await fx.harness.wakeScheduler.enqueueRelayWake({
        projectSlug: slug,
        threadId,
        messageId: id,
        content: `brief-${id}`,
        timestamp: fx.clock.nowMs,
      })
      await flushAsync()
      expect(fx.harness.blockedWakeRecovery.pendingCount()).toBe(1)
    }

    // 2. Terminal exit clears pending & timer and restores manual-resend fallback.
    await stashThread('exit')
    fx.terminals.get('t1p3')!.state = 'finished'
    fx.emitSnapshot()
    expectCleared()

    // 3. Terminal sleeping clears pending & timer and restores manual-resend fallback.
    await stashThread('sleep')
    fx.sleepingMap.t1p3 = {
      address: 't1p3',
      engine: 'agy',
      cwd: '/tmp',
      sleepingSince: fx.clock.nowMs,
    } as HerdrSleepState
    fx.emitSnapshot()
    expectCleared()
    delete fx.sleepingMap.t1p3

    // 4. Terminal replaced in store clears pending on next check without sending.
    await stashThread('replaced')
    const curThread = (await fx.store.listThreads(slug)).find(
      (t) => t.id === threadId,
    )!
    await fx.store.upsertThread(slug, {
      ...curThread,
      terminalAddress: 't1p99',
    })
    fx.screens.set('t1p3', AGY_READY_SCREEN)
    await fx.clock.advanceBy(1_000)
    await waitUntil(
      () => fx.harness.blockedWakeRecovery.pendingCount() === 0,
      'replaced cleaned',
    )
    expect(fx.sent).toHaveLength(0)
    expectCleared()
    await fx.store.upsertThread(slug, { ...curThread, terminalAddress: 't1p3' })

    // 5. Newer successful delivery cancels stashed wake silently (no fallback error).
    await stashThread('newer')
    fx.screens.set('t1p3', AGY_READY_SCREEN)
    await fx.harness.wakeScheduler.enqueueUserMessageWake({
      projectSlug: slug,
      target: { role: 'thread', threadId },
      messageId: 'msg_newer_ok',
      content: 'Fresh message after trust',
      timestamp: fx.clock.nowMs,
    })
    await flushAsync()
    expect(fx.sent).toHaveLength(1)
    expect(fx.sent[0]!.text).toContain('Fresh message after trust')
    expect(
      fx.harness.wakeScheduler.getTurnStatus(slug, { role: 'thread', threadId })
        ?.phase,
    ).toBe('working')
    expectCleared()
    await fx.harness.wakeScheduler.recordToolTurnClose(
      slug,
      { role: 'thread', threadId },
      { kind: 'no_reply_needed', reason: 'nothing_to_add' },
    )
    await fx.clock.advanceBy(5_000)
    expect(fx.sent).toHaveLength(1)

    // 6. MCP turn close cancels stashed wake silently (no fallback error).
    await stashThread('mcp')
    const ports = fx.harness.getMcpPorts()
    await ports.onTurnClosed({
      projectSlug: slug,
      role: 'thread',
      threadId,
      kind: 'no_reply_needed',
      reason: 'nothing_to_add',
    })
    expectCleared()
    expect(
      fx.harness.wakeScheduler.getTurnStatus(slug, { role: 'thread', threadId })
        ?.phase,
    ).toBe('silent')

    // 7. onMainSessionChanged cancels coordinator without touching thread.
    await stashThread('keep_thread')
    await fx.harness.wakeScheduler.enqueueUserMessageWake({
      projectSlug: slug,
      target: { role: 'coordinator' },
      messageId: 'msg_main_block',
      content: 'Main blocked',
      timestamp: fx.clock.nowMs,
    })
    await flushAsync()
    expect(fx.harness.blockedWakeRecovery.pendingCount()).toBe(2)
    await fx.harness.onMainSessionChanged(slug)
    expect(fx.harness.blockedWakeRecovery.pendingCount()).toBe(1)

    // 8. clearThreadState clears remaining thread entry.
    await fx.harness.clearThreadState(slug, threadId)
    expectCleared()

    // 9. Timeout cleans up entry & timer when dialog stays open past timeoutMs.
    await stashThread('timeout')
    await fx.clock.advanceBy(3_500)
    expectCleared()
    expect(fx.clock.activeCount()).toBe(0)

    // 10. clearProjectState & dispose clean up silently with zero fallback error or leaked timers.
    await stashThread('project_clear')
    await fx.harness.clearProjectState(slug)
    expectCleared()

    await stashThread('dispose')
    const statusCountBeforeDispose = fx.turnStatuses.length
    await fx.harness.dispose()
    expectCleared()
    expect(fx.turnStatuses.length).toBe(statusCountBeforeDispose)
    expect(fx.clock.activeCount()).toBe(0)
  })

  test('emits honest auto-recovering copy without Retry across en/zh-Hans and restores manual-resend wording on non-recoverable blocks and timeout', async () => {
    const manualRe = /then send again|再重新发送/i
    const autoRe = /automatically once ready|就绪后会自动发送消息/i
    const credErr = () =>
      new HerdrAgentStartupBlockedError({
        engine: 'agy',
        dialogKind: 'credential',
      })
    const author = { kind: 'human' as const }

    for (const locale of ['en', 'zh-Hans'] as const) {
      setMainLocale(locale)
      const fx = await createFixture({
        pollIntervalMs: 1_000,
        timeoutMs: 3_000,
      })
      const { slug, threadId } = await seedProjectWithMainAndThread(fx)
      const thTarget = { role: 'thread' as const, threadId }
      const coTarget = { role: 'coordinator' as const }
      const statusOf = (t: typeof thTarget | typeof coTarget) =>
        fx.harness.wakeScheduler.getTurnStatus(slug, t)
      const retryOf = (key: string, s: ProjectTurnStatus | null) =>
        findRetryableHumanPrompt(
          key,
          [
            {
              id: `h_${key}`,
              projectSlug: slug,
              target: key,
              author,
              content: 'Run suite',
              timestamp: 1,
            } as ProjectMessage,
          ],
          s,
        )
      const sendPrompt = async (
        target: typeof thTarget | typeof coTarget,
        id: string,
      ) => {
        await fx.harness.wakeScheduler.enqueueUserMessageWake({
          projectSlug: slug,
          target,
          messageId: `${id}_${locale}`,
          content: 'Run suite',
          timestamp: fx.clock.nowMs,
        })
        await flushAsync()
      }

      // 1. Recoverable folder_trust, sign_in, and credential blocks suppress Retry and use auto-recovering copy.
      for (const k of ['folder_trust', 'sign_in', 'credential'] as const) {
        const isSign = k === 'sign_in'
        const t = isSign ? coTarget : thTarget
        const key = isSign ? 'channel' : threadId
        const addr = isSign ? 't1p1' : 't1p3'
        const sentBefore = fx.sent.length
        fx.terminals.get(addr)!.status = { state: 'idle', msg: '' }
        const screen = isSign
          ? CODEX_SIGN_IN_SCREEN
          : k === 'folder_trust'
            ? AGY_FOLDER_TRUST_SCREEN
            : AGY_READY_SCREEN
        fx.screens.set(addr, screen)
        if (k === 'credential') fx.setSendErrorOnce(credErr())
        await sendPrompt(t, `msg_${k}`)
        const err = statusOf(t)
        expect([err?.phase, err?.reason, retryOf(key, err)]).toEqual([
          'error',
          'startup_blocked_recovering',
          null,
        ])
        expect(err?.error).toMatch(autoRe)
        expect(err?.error).not.toMatch(manualRe)

        fx.screens.set(addr, isSign ? CODEX_READY_SCREEN : AGY_READY_SCREEN)
        await fx.clock.advanceBy(1_000)
        await waitUntil(
          () => fx.sent.length === sentBefore + 1,
          `${locale}:${k}`,
        )
        expect(statusOf(t)?.phase).toBe('working')
        await fx.harness.wakeScheduler.recordToolTurnClose(slug, t, {
          kind: 'no_reply_needed',
          reason: 'nothing_to_add',
        })
        fx.terminals.get(addr)!.status = { state: 'idle', msg: '' }
      }

      // 2. Non-recoverable blocks (standalone, routine, second-time skipBlockedRecovery) keep manual wording & Retry.
      expect(formatStartupBlockedMessage('codex', 'sign_in', locale)).toMatch(
        manualRe,
      )
      fx.screens.set('t1p3', AGY_FOLDER_TRUST_SCREEN)
      const routine = await fx.harness.dispatchRoutineWake({
        projectSlug: slug,
        target: 'thread',
        threadId,
        routineId: `rtn_${locale}`,
        prompt: 'Routine check',
      })
      await expect(routine.promise).rejects.toThrow(manualRe)
      expect(statusOf(thTarget)?.reason).toBe('routine')

      await sendPrompt(thTarget, 'msg_second')
      fx.screens.set('t1p3', AGY_READY_SCREEN)
      fx.setSendErrorOnce(credErr())
      await fx.clock.advanceBy(1_000)
      await waitUntil(
        () =>
          fx.harness.blockedWakeRecovery.pendingCount() === 0 &&
          statusOf(thTarget)?.phase === 'error' &&
          statusOf(thTarget)?.reason === 'user_message',
        `${locale} 2nd`,
      )
      const secondErr = statusOf(thTarget)
      expect([secondErr?.reason, retryOf(threadId, secondErr)]).toEqual([
        'user_message',
        'Run suite',
      ])
      expect(secondErr?.error).toMatch(manualRe)

      // 3. Timeout, terminal exit, and sleep restore manual-resend wording + Retry; intentional cancelTarget stays silent.
      const expectFallbackRetry = (
        t: typeof thTarget | typeof coTarget,
        key: string,
      ) => {
        const s = statusOf(t)
        expect([s?.phase, s?.reason, retryOf(key, s)]).toEqual([
          'error',
          'user_message',
          'Run suite',
        ])
        expect(s?.error).toMatch(manualRe)
      }
      fx.screens.set('t1p1', CODEX_SIGN_IN_SCREEN)
      await sendPrompt(coTarget, 'msg_timeout')
      expect(statusOf(coTarget)?.reason).toBe('startup_blocked_recovering')
      await fx.clock.advanceBy(3_500)
      expectFallbackRetry(coTarget, 'channel')

      await sendPrompt(coTarget, 'msg_exit')
      fx.terminals.get('t1p1')!.state = 'finished'
      fx.emitSnapshot()
      expectFallbackRetry(coTarget, 'channel')
      fx.terminals.get('t1p1')!.state = 'live'

      await sendPrompt(coTarget, 'msg_sleep')
      fx.sleepingMap.t1p1 = {
        address: 't1p1',
        engine: 'codex',
        cwd: '/tmp',
        sleepingSince: fx.clock.nowMs,
      } as HerdrSleepState
      fx.emitSnapshot()
      expectFallbackRetry(coTarget, 'channel')
      delete fx.sleepingMap.t1p1

      // Duck-typed unknown engine falls back to terminal engine (`codex`); intentional cancelTarget emits no fallback.
      fx.screens.set('t1p1', CODEX_READY_SCREEN)
      fx.setSendErrorOnce(
        Object.assign(new Error('Agent waiting on sign-in'), {
          code: 'agent_blocked',
          engine: 'unknown',
          dialogKind: 'sign_in',
        }),
      )
      await sendPrompt(coTarget, 'msg_duck')
      expect(statusOf(coTarget)?.reason).toBe('startup_blocked_recovering')
      expect(statusOf(coTarget)?.error).toContain('Codex')
      const beforeCancel = fx.turnStatuses.length
      fx.harness.blockedWakeRecovery.cancelTarget(slug, coTarget)
      expect(fx.turnStatuses.length).toBe(beforeCancel)
    }
  })
})
