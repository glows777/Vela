import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HerdrSleepService } from '../../src/main/herdr/sleep-service.ts'
import { GitWorktreeService } from '../../src/main/herdr/worktree-service.ts'
import { ProjectHandoffService } from '../../src/main/projects/handoff.ts'
import {
  type ProjectHerdrClient,
  ProjectLauncher,
} from '../../src/main/projects/launcher.ts'
import { ProjectLibraryService } from '../../src/main/projects/library-service.ts'
import { ProjectNotificationCoalescer } from '../../src/main/projects/notifications.ts'
import { ProjectOrchestrator } from '../../src/main/projects/orchestrator.ts'
import { physicalPath } from '../../src/main/projects/paths.ts'
import {
  parseSessionLabelIdentity,
  reconcileProjects,
} from '../../src/main/projects/reconciler.ts'
import {
  ProjectSleepPolicy,
  type ProjectSleepServiceAdapter,
} from '../../src/main/projects/sleep-policy.ts'
import { ProjectStore } from '../../src/main/projects/store.ts'
import type {
  HerdrRunInput,
  HerdrSleepState,
  HerdrSnapshot,
  HerdrTerminal,
} from '../../src/shared/herdr.ts'
import {
  PROJECT_GIT_BRANCH_LABEL_KEY,
  PROJECT_ID_LABEL_KEY,
  PROJECT_LABEL_KEY,
  PROJECT_ROLE_LABEL_KEY,
  PROJECT_THREAD_LABEL_KEY,
  type ProjectNotificationEvent,
} from '../../src/shared/projects.ts'

const scratchDirs: string[] = []
const cleanupCallbacks: Array<() => Promise<void> | void> = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  scratchDirs.push(dir)
  return dir
}

function initGitRepo(name = 'sleep-repo'): string {
  const dir = makeTempDir(`vela-${name}-`)
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], {
    cwd: dir,
  })
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir })
  writeFileSync(join(dir, 'README.md'), '# sleep test\n')
  execFileSync('git', ['add', 'README.md'], { cwd: dir })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir })
  return physicalPath(dir)
}

function makeTerminal(overrides: Partial<HerdrTerminal> = {}): HerdrTerminal {
  return {
    address: overrides.address ?? 't1',
    machine: null,
    engine: 'claude',
    name: null,
    title: 'Worker',
    labels: {},
    argv: ['claude'],
    cwd: '/tmp/wt',
    state: 'live',
    created_ms: 1_000,
    finished_ms: null,
    pid: 9001,
    parent: null,
    cols: 120,
    rows: 40,
    keep: true,
    reason: null,
    exit_code: null,
    signal: null,
    turn: 1,
    reported: false,
    status: { state: 'done' },
    status_ms: 1_000,
    records: {},
    foreground: { pid: 9001, name: 'claude', argv: ['claude'], cwd: '/tmp/wt' },
    first_message: null,
    template: null,
    identity: '',
    ...overrides,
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

describe('ProjectNotificationCoalescer', () => {
  test('coalesces burst updates per project into one structured event ranked by urgency', async () => {
    const emitted: ProjectNotificationEvent[] = []
    const coalescer = new ProjectNotificationCoalescer({
      coalesceWindowMs: 30,
      onEmit: (ev) => emitted.push(ev),
    })
    cleanupCallbacks.push(() => coalescer.dispose())

    coalescer.enqueue({
      projectSlug: 'alpha',
      projectId: 'proj_a',
      projectName: 'Alpha',
      item: {
        threadId: 'thr_1',
        threadTitle: 'Auth refactor',
        kind: 'completed',
        summary: 'Ready for review',
        observedAt: 100,
      },
    })
    coalescer.enqueue({
      projectSlug: 'alpha',
      projectId: 'proj_a',
      projectName: 'Alpha',
      item: {
        threadId: 'thr_2',
        threadTitle: 'DB migration',
        kind: 'waiting_human',
        summary: 'Approve migration command',
        observedAt: 105,
      },
    })
    coalescer.enqueue({
      projectSlug: 'alpha',
      projectId: 'proj_a',
      projectName: 'Alpha',
      item: {
        threadId: 'thr_3',
        threadTitle: 'Benchmarks',
        kind: 'failed',
        summary: 'Exit code 1',
        observedAt: 110,
      },
    })
    // Separate project coalesces into its own event
    coalescer.enqueue({
      projectSlug: 'beta',
      projectId: 'proj_b',
      projectName: 'Beta',
      item: {
        threadId: 'thr_b1',
        threadTitle: 'Docs sync',
        kind: 'completed',
        summary: 'Synced docs',
        observedAt: 112,
      },
    })

    const deadline = Date.now() + 1_500
    while (emitted.length < 2 && Date.now() < deadline) {
      await Bun.sleep(10)
    }

    expect(emitted).toHaveLength(2)
    const alpha = emitted.find((e) => e.projectSlug === 'alpha')!
    expect(alpha.kind).toBe('waiting_human')
    expect(alpha.count).toBe(3)
    expect(alpha.waitingCount).toBe(1)
    expect(alpha.completedCount).toBe(1)
    expect(alpha.failedCount).toBe(1)
    expect(alpha.title).toBe('Alpha: 3 updates')
    expect(alpha.body).toContain('1 waiting on you')
    expect(alpha.body).toContain('1 failed')
    expect(alpha.body).toContain('1 completed')

    const beta = emitted.find((e) => e.projectSlug === 'beta')!
    expect(beta.kind).toBe('completed')
    expect(beta.count).toBe(1)
    expect(beta.title).toBe('Beta: Docs sync')
  })
})

describe('H2 session-identity wiring across adoptTerminal, reconciler, and Auto-Sleep', () => {
  test('resolves non-GUI hc terminals via H2 P1/P2/P4 claims and writes through vela.session unconditionally', async () => {
    const agentDir = makeTempDir('vela-h2-agent-')
    const fakeHome = makeTempDir('vela-h2-home-')
    const repo = initGitRepo('h2-wiring')
    const store = new ProjectStore({ agentDir, env: {} })
    const libraryService = new ProjectLibraryService({ store })
    const worktreeService = new GitWorktreeService({ home: fakeHome })
    cleanupCallbacks.push(() => worktreeService.dispose())

    const proj = await store.createProject({
      name: 'H2 Wired',
      repos: [{ id: 'r1', path: repo, machine: null, defaultBranch: 'main' }],
    })

    const terminals = new Map<string, HerdrTerminal>()
    // Non-GUI `hc run` terminal (NO `vela.gui=1`!) carrying P4 `--resume` argv claim
    const nonGuiId = '11111111-2222-4333-8444-555555555555'
    terminals.set(
      't-cli',
      makeTerminal({
        address: 't-cli',
        engine: 'claude',
        argv: ['claude', '--resume', nonGuiId],
        cwd: repo,
        labels: {}, // NO vela.gui=1 and NO vela.session yet!
      }),
    )

    const labelWrites: Array<{
      address: string
      labels: Record<string, string>
    }> = []
    const getSnapshot = (): HerdrSnapshot => ({
      connection: 'connected',
      socketPath: '/tmp/h2-hc.sock',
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

    const herdrClient: ProjectHerdrClient = {
      getSnapshot,
      async run(input: HerdrRunInput) {
        const term = makeTerminal({
          address: `t-new-${terminals.size + 1}`,
          argv: [...(input.argv ?? [])],
          cwd: input.cwd ?? repo,
          labels: { ...(input.labels ?? {}) },
        })
        terminals.set(term.address, term)
        return term
      },
      async get(address) {
        const found = terminals.get(address)
        if (!found) throw new Error(`Missing terminal ${address}`)
        return found
      },
      async label(address, labels) {
        const found = terminals.get(address)!
        labelWrites.push({ address, labels })
        const updated = { ...found, labels: { ...found.labels, ...labels } }
        terminals.set(address, updated)
        return updated
      },
    }

    const persisted = new Set<string>()
    const launcher = new ProjectLauncher({
      store,
      libraryService,
      worktreeService,
      herdrClient,
      persistedSessionLabels: persisted,
      launchOptions: { home: fakeHome, env: {} },
    })

    // Adopt non-GUI terminal WITHOUT any custom resolver -> H2 P4 resolves & writes vela.session!
    const adopted = await launcher.adoptTerminal(proj.slug, 't-cli')
    expect(adopted.terminal.labels['vela.session']).toBe(
      `claude:id:${nonGuiId}`,
    )
    expect(adopted.thread.sessionLabel).toBe(`claude:id:${nonGuiId}`)

    // Simulate in-TUI `/resume` switching session ID via P1 live OSC 7577 (beats P3 vela.session!)
    const resumedId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
    const currentTerm = terminals.get('t-cli')!
    terminals.set('t-cli', {
      ...currentTerm,
      engine: 'codex',
      argv: ['codex'],
      foreground: { pid: 9001, name: 'codex', argv: ['codex'], cwd: repo },
      records: { '7577': { state: 'ok', msg: `codex resume ${resumedId}` } },
    })

    await reconcileProjects(store, getSnapshot(), {
      labelTerminal: (addr, labels) => herdrClient.label(addr, labels),
      persistedSessionLabels: persisted,
    })

    expect(terminals.get('t-cli')!.labels['vela.session']).toBe(
      `codex:id:${resumedId}`,
    )
    const threadsAfter = await store.listThreads(proj.slug)
    expect(threadsAfter[0]!.sessionLabel).toBe(`codex:id:${resumedId}`)
    expect(threadsAfter[0]!.engine).toBe('codex')

    // Regression (Blocker #4c): parseSessionLabelIdentity delegates to H2 parseHerdrSessionLabel + toStaticResumeTarget
    const piUuid = '11111111-2222-4333-8444-555555555555'
    const piFile = `/tmp/pi-sessions/2026-12-26_${piUuid}.jsonl`
    expect(parseSessionLabelIdentity(`pi:file:${piFile}`)).toEqual({
      engine: 'pi',
      sessionId: piUuid,
      sessionLabel: `pi:file:${piFile}`,
      path: piFile,
    })
  })

  test('Auto-Sleep reclaims idle/Done threads via real HerdrSleepService + restores project labels & recovers O(1) across 0-PTY restart', async () => {
    const agentDir = makeTempDir('vela-sleep-agent-')
    const fakeHome = makeTempDir('vela-sleep-home-')
    const repo = initGitRepo('auto-sleep')
    const store = new ProjectStore({ agentDir, env: {} })
    const worktreeService = new GitWorktreeService({ home: fakeHome })
    cleanupCallbacks.push(() => worktreeService.dispose())

    const enabledProj = await store.createProject({
      name: 'Auto Sleep On',
      autoSleepIdleThreads: true,
      repos: [{ id: 'r1', path: repo, machine: null, defaultBranch: 'main' }],
    })
    const disabledProj = await store.createProject({
      name: 'Auto Sleep Off',
      autoSleepIdleThreads: false,
      repos: [{ id: 'r1', path: repo, machine: null, defaultBranch: 'main' }],
    })

    let nowMs = 1_000_000
    let seq = 1
    let sleepingMap: Record<string, HerdrSleepState> = {}
    const terminals = new Map<string, HerdrTerminal>()
    const sessionUuid = '22222222-3333-4444-8555-666666666666'

    const tDone = makeTerminal({
      address: 't-done',
      engine: 'claude',
      argv: ['claude', '--resume', sessionUuid],
      cwd: repo,
      created_ms: 100_000,
      status_ms: 100_000,
      status: { state: 'done' },
      labels: {
        [PROJECT_LABEL_KEY]: enabledProj.slug,
        [PROJECT_ROLE_LABEL_KEY]: 'thread',
        [PROJECT_THREAD_LABEL_KEY]: 'thr_done',
        [PROJECT_ID_LABEL_KEY]: enabledProj.id,
        [PROJECT_GIT_BRANCH_LABEL_KEY]: 'vela/auto-sleep-on/task-1',
      },
    })
    const tNoSession = makeTerminal({
      address: 't-nosess',
      engine: 'claude',
      argv: ['claude'],
      cwd: repo,
      created_ms: 100_000,
      status_ms: 100_000,
      status: { state: 'done' },
      labels: {
        [PROJECT_LABEL_KEY]: enabledProj.slug,
        [PROJECT_ROLE_LABEL_KEY]: 'thread',
        [PROJECT_THREAD_LABEL_KEY]: 'thr_nosess',
        [PROJECT_ID_LABEL_KEY]: enabledProj.id,
      },
    })
    const tDisabled = makeTerminal({
      address: 't-disabled',
      engine: 'claude',
      argv: ['claude', '--resume', sessionUuid],
      cwd: repo,
      created_ms: 100_000,
      status_ms: 100_000,
      status: { state: 'done' },
      labels: {
        [PROJECT_LABEL_KEY]: disabledProj.slug,
        [PROJECT_ROLE_LABEL_KEY]: 'thread',
        [PROJECT_THREAD_LABEL_KEY]: 'thr_off',
        [PROJECT_ID_LABEL_KEY]: disabledProj.id,
      },
    })
    terminals.set(tDone.address, tDone)
    terminals.set(tNoSession.address, tNoSession)
    terminals.set(tDisabled.address, tDisabled)

    await store.upsertThread(enabledProj.slug, {
      id: 'thr_done',
      title: 'Done Worker',
      terminalAddress: 't-done',
      machine: null,
      engine: 'claude',
      worktreePath: repo,
      branch: 'vela/auto-sleep-on/task-1',
      status: 'done',
      pinned: false,
      createdAt: 100_000,
      updatedAt: 100_000,
    })
    await store.upsertThread(enabledProj.slug, {
      id: 'thr_nosess',
      title: 'Unresumable Worker',
      terminalAddress: 't-nosess',
      machine: null,
      engine: 'claude',
      worktreePath: repo,
      status: 'done',
      pinned: false,
      createdAt: 100_000,
      updatedAt: 100_000,
    })
    await store.upsertThread(disabledProj.slug, {
      id: 'thr_off',
      title: 'Keep Awake Worker',
      terminalAddress: 't-disabled',
      machine: null,
      engine: 'claude',
      worktreePath: repo,
      status: 'done',
      pinned: false,
      createdAt: 100_000,
      updatedAt: 100_000,
    })

    const getSnapshot = (): HerdrSnapshot => ({
      connection: 'connected',
      socketPath: '/tmp/sleep-hc.sock',
      version: '0.1.23',
      coreName: 'local',
      features: [],
      terminals: [...terminals.values()],
      machines: [],
      docs: {},
      templates: [],
      herdrAppAvailable: false,
      sessionTitles: {},
      sleeping: sleepingMap,
    })

    const herdrClient: ProjectHerdrClient = {
      getSnapshot,
      async run(input: HerdrRunInput) {
        const address = `t-woken-${seq++}`
        const term = makeTerminal({
          address,
          argv: [...(input.argv ?? [])],
          cwd: input.cwd ?? repo,
          labels: { ...(input.labels ?? {}) },
          state: 'live',
          status: { state: 'working' },
        })
        terminals.set(address, term)
        return term
      },
      async get(address) {
        const found = terminals.get(address)
        if (!found) throw new Error(`Missing terminal ${address}`)
        return found
      },
      async label(address, labels) {
        const found = terminals.get(address)!
        const updated = { ...found, labels: { ...found.labels, ...labels } }
        terminals.set(address, updated)
        return updated
      },
      async kill(address) {
        const found = terminals.get(address)!
        const finished = { ...found, state: 'finished', exit_code: 0 }
        terminals.set(address, finished)
        return finished
      },
      async rm(address) {
        terminals.delete(address)
      },
      async keys(address) {
        const found = terminals.get(address)
        if (found) {
          terminals.set(address, { ...found, state: 'finished', exit_code: 0 })
        }
        return { turn: 1, status: 'done' }
      },
      async readScreen() {
        return { text: '', complete: true, how: 'screen', why: null }
      },
    }

    // Wire a REAL HerdrSleepService instance!
    const sleepService = new HerdrSleepService({
      client: {
        getSnapshot,
        get: (a) => herdrClient.get(a),
        kill: (a) => herdrClient.kill!(a),
        rm: (a) => herdrClient.rm!(a),
        keys: (a) => herdrClient.keys!(a, []),
        readScreen: (a) => herdrClient.readScreen!(a),
        label: (a, l) => herdrClient.label(a, l),
        attach: async () => {
          throw new Error('attach unused in relaunch-tab mode')
        },
        setSleeping: (next) => {
          sleepingMap = { ...next }
        },
        setPtyHeadroom: () => {},
      },
      launchTerminal: (input) => herdrClient.run(input),
      sweepIntervalMs: 0,
      pollMs: 10,
      quitGraceMs: 200,
      now: () => nowMs,
      sleep: (ms) => Bun.sleep(ms),
      psRunner: async () => '',
      killProcessGroup: () => {},
    })
    cleanupCallbacks.push(() => sleepService.dispose())

    const policy = new ProjectSleepPolicy({
      store,
      herdrClient,
      worktreeService,
      sleepService: sleepService as ProjectSleepServiceAdapter,
      launchOptions: { home: fakeHome, env: {} },
      doneIdleMs: 60_000,
      idleThreadMs: 300_000,
      sweepIntervalMs: 0,
      now: () => nowMs,
    })
    cleanupCallbacks.push(() => policy.dispose())

    // Sweep reclaims ONLY `thr_done` (autoSleepIdleThreads=true + confirmed H2 session);
    // skips `thr_nosess` (no_session) and ignores `thr_off` (autoSleepIdleThreads=false).
    const sweep = await policy.sweepIdleThreads()
    expect(sweep.slept).toHaveLength(1)
    expect(sweep.slept[0]!.slept).toBe(true)
    if (sweep.slept[0]!.slept) {
      expect(sweep.slept[0]!.threadId).toBe('thr_done')
      expect(sweep.slept[0]!.sessionLabel).toBe(`claude:id:${sessionUuid}`)
    }
    expect(sweep.skipped).toEqual([
      {
        projectSlug: enabledProj.slug,
        threadId: 'thr_nosess',
        reason: 'no_session',
      },
    ])
    expect(sleepService.isSleeping('t-done')).toBe(true)
    expect(sleepService.isSleeping('t-disabled')).toBe(false)

    // H2 `vela.session` written to BOTH `hc` and `threads.json`
    expect(terminals.get('t-done')!.labels['vela.session']).toBe(
      `claude:id:${sessionUuid}`,
    )
    const persistedBeforeWake = (
      await store.listThreads(enabledProj.slug)
    ).find((t) => t.id === 'thr_done')!
    expect(persistedBeforeWake.sessionLabel).toBe(`claude:id:${sessionUuid}`)

    // Instant O(1) wake via sleepService restores ALL project labels and updates threads.json!
    nowMs += 10_000
    const woke = await policy.wakeThread(enabledProj.slug, 'thr_done')
    expect(woke.woken).toBe(true)
    if (woke.woken) {
      expect(woke.mode).toBe('sleep_service')
      expect(woke.terminal.argv).toEqual(['claude', '--resume', sessionUuid])
      expect(woke.terminal.labels[PROJECT_LABEL_KEY]).toBe(enabledProj.slug)
      expect(woke.terminal.labels[PROJECT_ROLE_LABEL_KEY]).toBe('thread')
      expect(woke.terminal.labels[PROJECT_THREAD_LABEL_KEY]).toBe('thr_done')
      expect(woke.terminal.labels[PROJECT_GIT_BRANCH_LABEL_KEY]).toBe(
        'vela/auto-sleep-on/task-1',
      )
      expect(woke.terminal.labels['vela.session']).toBe(
        `claude:id:${sessionUuid}`,
      )
      expect(woke.thread.terminalAddress).toBe(woke.terminal.address)
    }

    // Simulate full 0-PTY reclamation + host restart (terminal vanished from hc completely!)
    if (woke.woken) {
      terminals.delete(woke.terminal.address)
    }
    const zeroPtyWoke = await policy.wakeThread(enabledProj.slug, 'thr_done')
    expect(zeroPtyWoke.woken).toBe(true)
    if (zeroPtyWoke.woken) {
      expect(zeroPtyWoke.mode).toBe('zero_pty_resume')
      expect(zeroPtyWoke.terminal.argv[0]).toBe('claude')
      expect(zeroPtyWoke.terminal.argv.slice(-2)).toEqual([
        '--resume',
        sessionUuid,
      ])
      expect(zeroPtyWoke.terminal.labels[PROJECT_LABEL_KEY]).toBe(
        enabledProj.slug,
      )
      expect(zeroPtyWoke.terminal.labels['vela.session']).toBe(
        `claude:id:${sessionUuid}`,
      )
      expect(physicalPath(zeroPtyWoke.terminal.cwd)).toBe(physicalPath(repo))
    }

    // Regression (Blocker #4a & #4b): adopted non-worktree thread preserves original checkout cwd across 0-PTY wake,
    // and failing/missing kill/rm during live reclaimZeroPty reports failure loudly instead of claiming slept: true.
    const adoptedRepo = initGitRepo('adopted-non-wt')
    const adoptedId = '33333333-4444-4555-8666-777777777777'
    const adoptedTerm = makeTerminal({
      address: 't-adopted-checkout',
      engine: 'claude',
      argv: ['claude', '--resume', adoptedId],
      cwd: adoptedRepo,
      foreground: {
        pid: 9200,
        name: 'claude',
        argv: ['claude', '--resume', adoptedId],
        cwd: adoptedRepo,
      },
      labels: {},
    })
    terminals.set(adoptedTerm.address, adoptedTerm)

    const libraryService = new ProjectLibraryService({ store })
    const launcher = new ProjectLauncher({
      store,
      libraryService,
      worktreeService,
      herdrClient,
      launchOptions: { home: fakeHome, env: {} },
    })
    const adopted = await launcher.adoptTerminal(
      enabledProj.slug,
      adoptedTerm.address,
    )
    expect(adopted.thread.worktreePath).toBeUndefined()
    expect(adopted.thread.cwd).toBe(adoptedRepo)

    // Failing kill() under reclaimZeroPty MUST return slept: false (kill_failed), not lie slept: true!
    const failingPolicy = new ProjectSleepPolicy({
      store,
      herdrClient: {
        ...herdrClient,
        async kill() {
          throw new Error('EPERM: cannot kill PTY')
        },
      },
      worktreeService,
      sleepService: null,
      launchOptions: { home: fakeHome, env: {} },
      sweepIntervalMs: 0,
    })
    cleanupCallbacks.push(() => failingPolicy.dispose())
    const failSleep = await failingPolicy.sleepThread(
      enabledProj.slug,
      adopted.thread.id,
      { manual: true, reclaimZeroPty: true },
    )
    expect(failSleep.slept).toBe(false)
    if (!failSleep.slept) {
      expect(failSleep.reason).toBe('kill_failed')
    }

    // Now simulate full 0-PTY disappearance -> wakeThread MUST restore exact adopted checkout cwd (NOT projectDir)!
    terminals.delete(adoptedTerm.address)
    const adoptedWoke = await policy.wakeThread(
      enabledProj.slug,
      adopted.thread.id,
    )
    expect(adoptedWoke.woken).toBe(true)
    if (adoptedWoke.woken) {
      expect(adoptedWoke.mode).toBe('zero_pty_resume')
      expect(physicalPath(adoptedWoke.terminal.cwd)).toBe(
        physicalPath(adoptedRepo),
      )
      expect(physicalPath(adoptedWoke.terminal.cwd)).not.toBe(
        physicalPath(store.layoutFor(enabledProj.slug).projectDir),
      )
    }

    // Regression (#1278): sweepIdleThreads MUST NOT auto-sleep `ready_for_review` threads (only `done`),
    // and remote `done` threads close cleanly to 0-PTY with graceful keys and resume on `thread.machine`.
    const readyUuid = '44444444-5555-4666-8777-888888888888'
    const remoteUuid = '55555555-6666-4777-8888-999999999999'
    terminals.set(
      't-ready',
      makeTerminal({
        address: 't-ready',
        engine: 'agy',
        argv: ['agy', '--resume', readyUuid],
        cwd: repo,
        created_ms: 100_000,
        status_ms: 100_000,
        status: { state: 'done' },
        labels: {
          [PROJECT_LABEL_KEY]: enabledProj.slug,
          [PROJECT_ROLE_LABEL_KEY]: 'thread',
          [PROJECT_THREAD_LABEL_KEY]: 'thr_ready',
          [PROJECT_ID_LABEL_KEY]: enabledProj.id,
          'vela.session': `agy:id:${readyUuid}`,
        },
      }),
    )
    terminals.set(
      'box/t-remote-done',
      makeTerminal({
        address: 'box/t-remote-done',
        machine: 'box',
        engine: 'agy',
        argv: ['agy', '--model', 'gemini-4-neon', '--resume', remoteUuid],
        cwd: '/remote/wt',
        created_ms: 100_000,
        status_ms: 100_000,
        status: { state: 'done' },
        labels: {
          [PROJECT_LABEL_KEY]: enabledProj.slug,
          [PROJECT_ROLE_LABEL_KEY]: 'thread',
          [PROJECT_THREAD_LABEL_KEY]: 'thr_remote_done',
          [PROJECT_ID_LABEL_KEY]: enabledProj.id,
          'vela.session': `agy:id:${remoteUuid}`,
        },
      }),
    )
    await store.upsertThread(enabledProj.slug, {
      id: 'thr_ready',
      title: 'In Review Thread',
      terminalAddress: 't-ready',
      machine: null,
      engine: 'agy',
      worktreePath: repo,
      status: 'ready_for_review',
      pinned: false,
      createdAt: 100_000,
      updatedAt: 100_000,
    })
    await store.upsertThread(enabledProj.slug, {
      id: 'thr_remote_done',
      title: 'Remote Done Thread',
      terminalAddress: 'box/t-remote-done',
      machine: 'box',
      engine: 'agy',
      worktreePath: '/remote/wt',
      status: 'done',
      pinned: false,
      createdAt: 100_000,
      updatedAt: 100_000,
    })

    nowMs += 30 * 60_000
    const sweep2 = await policy.sweepIdleThreads()
    expect(
      sweep2.slept.some((r) => r.slept && r.threadId === 'thr_ready'),
    ).toBe(false)
    expect(terminals.get('t-ready')?.state).toBe('live')
    expect(
      sweep2.slept.some(
        (r) =>
          r.slept && r.threadId === 'thr_remote_done' && r.mode === 'zero_pty',
      ),
    ).toBe(true)
    expect(terminals.has('box/t-remote-done')).toBe(false)

    // Regression (B3): remote graceful quit survives transient `get()` errors and uses the fresh
    // `get()` result (NOT stale cached `getSnapshot()` `state: 'live'`) so a cleanly exited remote
    // Done thread skips redundant `kill()` and proceeds straight to `rm()`.
    const remoteCleanUuid = '66666666-7777-4888-8999-000000000000'
    const staleRemoteTerm = makeTerminal({
      address: 'box/t-remote-graceful',
      machine: 'box',
      engine: 'agy',
      argv: ['agy', '--resume', remoteCleanUuid],
      cwd: '/remote/wt2',
      state: 'live',
      status: { state: 'done' },
      labels: {
        [PROJECT_LABEL_KEY]: enabledProj.slug,
        [PROJECT_ROLE_LABEL_KEY]: 'thread',
        [PROJECT_THREAD_LABEL_KEY]: 'thr_remote_graceful',
        [PROJECT_ID_LABEL_KEY]: enabledProj.id,
        'vela.session': `agy:id:${remoteCleanUuid}`,
      },
    })
    await store.upsertThread(enabledProj.slug, {
      id: 'thr_remote_graceful',
      title: 'Remote Graceful Quit',
      terminalAddress: 'box/t-remote-graceful',
      machine: 'box',
      engine: 'agy',
      sessionLabel: `agy:id:${remoteCleanUuid}`,
      worktreePath: '/remote/wt2',
      status: 'done',
      pinned: false,
      createdAt: 100_000,
      updatedAt: 100_000,
    })
    let getCalls = 0
    const killCalls: string[] = []
    const rmCalls: string[] = []
    const remotePolicy = new ProjectSleepPolicy({
      store,
      herdrClient: {
        // Snapshot deliberately remains stale (`state: 'live'`) even after `get()` observes `finished`.
        getSnapshot: () => ({
          connection: 'connected',
          socketPath: '/tmp/fake.sock',
          herdrAppAvailable: false,
          machines: [],
          terminals: [staleRemoteTerm],
          templates: [],
          docs: {},
        }),
        get: async () => {
          getCalls += 1
          if (getCalls === 1) throw new Error('transient ssh glitch')
          return { ...staleRemoteTerm, state: 'finished', exit_code: 0 }
        },
        keys: async () => ({ sent: true }),
        kill: async (addr) => {
          killCalls.push(addr)
          throw new Error('kill rejected on finished terminal')
        },
        rm: async (addr) => {
          rmCalls.push(addr)
        },
        run: async () => staleRemoteTerm,
        label: async () => staleRemoteTerm,
        send: async () => ({ sent: true }),
      },
      worktreeService,
      sweepIntervalMs: 0,
      now: () => nowMs,
    })
    cleanupCallbacks.push(() => remotePolicy.dispose())
    const remoteRes = await remotePolicy.sleepThread(
      enabledProj.slug,
      'thr_remote_graceful',
      { manual: true, reclaimZeroPty: true },
    )
    expect(remoteRes.slept).toBe(true)
    expect(getCalls).toBeGreaterThanOrEqual(2)
    expect(killCalls).toEqual([])
    expect(rmCalls).toEqual(['box/t-remote-graceful'])

    // Regression (Codex P1): resolveThread surfaces close failures loudly while preserving persisted `done` status & event.
    await store.upsertThread(enabledProj.slug, {
      id: 'thr_fail_close',
      title: 'Close Failure Thread',
      terminalAddress: 't-fail-close',
      machine: null,
      engine: 'agy',
      worktreePath: repo,
      status: 'ready_for_review',
      pinned: false,
      createdAt: 100_000,
      updatedAt: 100_000,
    })
    const events: string[] = []
    const handoff = new ProjectHandoffService({ store, launcher, herdrClient })
    const failingSleepPolicy = {
      touchActivity: () => {},
      sleepThread: async () => {
        throw new Error('disk write denied')
      },
    } as unknown as ProjectSleepPolicy
    const orch = new ProjectOrchestrator({
      store,
      launcher,
      handoff,
      herdrClient,
      sleepPolicy: failingSleepPolicy,
      onEvent: (ev) => events.push(ev.type),
    })
    cleanupCallbacks.push(() => orch.dispose())
    await expect(
      orch.resolveThread(enabledProj.slug, 'thr_fail_close'),
    ).rejects.toThrow(
      'Marked thread "thr_fail_close" done, but failed to close its terminal: disk write denied',
    )
    expect(events).toContain('thread_resolved')
    const afterFail = (await store.listThreads(enabledProj.slug)).find(
      (t) => t.id === 'thr_fail_close',
    )
    expect(afterFail?.status).toBe('done')
  })
})
