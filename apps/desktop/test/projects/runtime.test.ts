import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HerdrClient } from '../../src/main/herdr/client.ts'
import { GitWorktreeService } from '../../src/main/herdr/worktree-service.ts'
import { physicalPath } from '../../src/main/projects/paths.ts'
import {
  ProjectRuntime,
  type ProjectRuntimeEvent,
  type ProjectRuntimeHerdrHost,
} from '../../src/main/projects/runtime.ts'
import {
  inspectProjectsControllerLock,
  ProjectsControllerLockError,
} from '../../src/main/projects/socket-lock.ts'
import type { Message } from '../../src/shared/bridge-messages.ts'
import type {
  HerdrRunInput,
  HerdrSnapshot,
  HerdrTerminal,
  HerdrTranscriptState,
} from '../../src/shared/herdr.ts'
import {
  PROJECT_GIT_BRANCH_LABEL_KEY,
  PROJECT_ID_LABEL_KEY,
  PROJECT_LABEL_KEY,
  PROJECT_ROLE_LABEL_KEY,
  PROJECT_THREAD_LABEL_KEY,
} from '../../src/shared/projects.ts'

const scratchDirs: string[] = []
const cleanupCallbacks: Array<() => Promise<void> | void> = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  scratchDirs.push(dir)
  return dir
}

function initGitRepo(name = 'rt-repo'): string {
  const dir = makeTempDir(`vela-${name}-`)
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], {
    cwd: dir,
  })
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir })
  writeFileSync(join(dir, 'README.md'), '# runtime test\n')
  execFileSync('git', ['add', 'README.md'], { cwd: dir })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir })
  return physicalPath(dir)
}

function createControllableHerdrHost(home: string) {
  let seq = 1
  let connection: HerdrSnapshot['connection'] = 'connected'
  const terminals = new Map<string, HerdrTerminal>()
  const snapshotListeners = new Set<(s: HerdrSnapshot) => void>()
  const transcriptListeners = new Set<
    (state: HerdrTranscriptState<Message>) => void
  >()
  const transcripts = new Map<string, HerdrTranscriptState<Message>>()
  const worktreeService = new GitWorktreeService({ home })

  const buildSnapshot = (): HerdrSnapshot => ({
    connection,
    socketPath: '/tmp/isolated-rt-hc.sock',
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
          pid: 5100 + seq,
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
      async get(terminal: string): Promise<HerdrTerminal> {
        const found = terminals.get(terminal)
        if (!found) throw new Error(`Terminal not found: ${terminal}`)
        return found
      },
      async label(
        terminal: string,
        labels: Record<string, string>,
      ): Promise<HerdrTerminal> {
        const existing = terminals.get(terminal)
        if (!existing) throw new Error(`Terminal not found: ${terminal}`)
        const updated = {
          ...existing,
          labels: { ...existing.labels, ...labels },
        }
        terminals.set(terminal, updated)
        emitSnapshot()
        return updated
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
      onUpdate(listener) {
        transcriptListeners.add(listener)
        return () => transcriptListeners.delete(listener)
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
    setConnection(next: HerdrSnapshot['connection']) {
      connection = next
      emitSnapshot()
    },
    updateTerminal(address: string, patch: Partial<HerdrTerminal>) {
      const existing = terminals.get(address)
      if (!existing) throw new Error(`Missing terminal ${address}`)
      terminals.set(address, { ...existing, ...patch })
      emitSnapshot()
    },
    emitTranscript(state: HerdrTranscriptState<Message>) {
      transcripts.set(state.terminal, state)
      for (const listener of transcriptListeners) listener(state)
    },
    dispose() {
      worktreeService.dispose()
      snapshotListeners.clear()
      transcriptListeners.clear()
    },
  }
}

function waitForRuntimeEvent<T extends ProjectRuntimeEvent['type']>(
  runtime: ProjectRuntime,
  type: T,
  predicate: (
    event: Extract<ProjectRuntimeEvent, { type: T }>,
  ) => boolean = () => true,
  timeoutMs = 5_000,
): Promise<Extract<ProjectRuntimeEvent, { type: T }>> {
  return new Promise((resolveEvent, rejectEvent) => {
    const timer = setTimeout(() => {
      unsubscribe()
      rejectEvent(
        new Error(
          `Timed out after ${timeoutMs}ms waiting for ProjectRuntime event "${type}".`,
        ),
      )
    }, timeoutMs)
    const unsubscribe = runtime.subscribe((event) => {
      if (event.type !== type) return
      const typed = event as Extract<ProjectRuntimeEvent, { type: T }>
      if (!predicate(typed)) return
      clearTimeout(timer)
      unsubscribe()
      resolveEvent(typed)
    })
  })
}

function findBinary(name: string): string | null {
  try {
    const out = execFileSync('which', [name], { encoding: 'utf8' }).trim()
    return out || null
  } catch {
    return null
  }
}

afterEach(async () => {
  while (cleanupCallbacks.length > 0) {
    const fn = cleanupCallbacks.pop()!
    await fn()
  }
  while (scratchDirs.length > 0) {
    rmSync(scratchDirs.pop()!, { recursive: true, force: true })
  }
})

describe('ProjectRuntime lifecycle, reconnect reconciliation, and Todo projection', () => {
  test('enforces single-controller PID lock, reconciles on reconnect, and projects passive native Todos', async () => {
    const agentDir = makeTempDir('vela-rt-agent-')
    const fakeHome = makeTempDir('vela-rt-home-')
    const repo = initGitRepo('rt-main')
    const controllable = createControllableHerdrHost(fakeHome)
    cleanupCallbacks.push(() => controllable.dispose())

    const runtime = new ProjectRuntime({
      herdr: controllable.host,
      paths: { agentDir, env: {} },
      controllerOwner: 'desktop',
      launchOptions: { home: fakeHome, env: {} },
    })
    const events: ProjectRuntimeEvent[] = []
    runtime.subscribe((ev) => events.push(ev))

    await runtime.start()
    expect(runtime.getState().started).toBe(true)
    expect(runtime.getState().lock?.owner).toBe('desktop')
    expect((await inspectProjectsControllerLock(runtime.root)).state).toBe(
      'live',
    )

    // Second runtime (e.g. headless `bun run bridge`) targeting same agentDir MUST fail loudly!
    const contender = new ProjectRuntime({
      herdr: controllable.host,
      paths: { agentDir, env: {} },
      controllerOwner: 'bridge',
    })
    await expect(contender.start()).rejects.toThrow(ProjectsControllerLockError)

    // Create project + launch Main + launch Worker
    const proj = await runtime.createProject({
      name: 'Orion',
      repos: [{ id: 'r1', path: repo, machine: null, defaultBranch: 'main' }],
    })
    const main = await runtime.launchMain(proj.slug)
    expect(main.terminal.cwd).toBe(
      runtime.store.layoutFor(proj.slug).projectDir,
    )

    const worker = await runtime.launchWorkerThread(proj.slug, {
      title: 'Implement C1',
      repoId: 'r1',
      runSetupScript: false,
    })
    cleanupCallbacks.push(async () => {
      await controllable.host.worktreeService
        .removeWorktree({
          machine: null,
          worktreePath: worker.worktree.worktreePath,
          deleteBranch: true,
          force: true,
        })
        .catch(() => {})
    })

    // Passive Todo projection: null before any native Todo tool call
    expect(
      await runtime.getThreadTodoSummary(proj.slug, worker.thread.id),
    ).toBeNull()
    expect(runtime.projectThreadTodo([])).toBeNull()

    // Live native TodoWrite update -> emits thread_todo_updated once (deduplicated on identical push)
    const todoTranscript: HerdrTranscriptState<Message> = {
      terminal: worker.terminal.address,
      binding: {
        kind: 'file',
        engine: 'claude',
        sessionId: 's1',
        source: 'label',
      },
      messages: [
        {
          id: 'm1',
          sessionId: 's1',
          role: 'assistant',
          text: '',
          createdAt: '2026-12-26T10:00:00Z',
          tools: [
            {
              id: 'tw1',
              name: 'TodoWrite',
              input: {
                todos: [
                  { content: 'Lock', status: 'completed' },
                  { content: 'Reconcile', status: 'in_progress' },
                ],
              },
              status: 'done',
            },
          ],
        },
      ],
      hasEarlier: false,
      totalLines: 1,
    }
    const firstTodoEvent = waitForRuntimeEvent(runtime, 'thread_todo_updated')
    controllable.emitTranscript(todoTranscript)
    controllable.emitTranscript(todoTranscript)
    await firstTodoEvent

    const todoEvents = events.filter((e) => e.type === 'thread_todo_updated')
    expect(todoEvents).toHaveLength(1)
    expect(
      await runtime.getThreadTodoSummary(proj.slug, worker.thread.id),
    ).toEqual({
      completed: 1,
      total: 2,
      items: [
        { text: 'Lock', status: 'completed' },
        { text: 'Reconcile', status: 'in_progress' },
      ],
    })

    // Simulate `hc` disconnect -> worker finishes with error while offline -> reconnect!
    controllable.setConnection('disconnected')
    controllable.terminals.set(worker.terminal.address, {
      ...controllable.terminals.get(worker.terminal.address)!,
      state: 'finished',
      exit_code: 2,
      status: { state: 'error', msg: 'Tests failed' },
    })
    controllable.setConnection('connected')

    // Wait for async reconcile queue to settle
    const reconciled = await runtime.reconcileNow()
    expect(reconciled.projects[0]?.projectSlug).toBe(proj.slug)
    const threadsAfter = await runtime.listThreads(proj.slug)
    expect(threadsAfter[0]?.status).toBe('waiting_human')

    const wakeBatches = events.filter((e) => e.type === 'wake_events')
    expect(
      wakeBatches.some((b) =>
        b.events.some(
          (w) => w.threadId === worker.thread.id && w.kind === 'error',
        ),
      ),
    ).toBe(true)

    // Dispose releases PID lock cleanly so a subsequent controller can start!
    await runtime.dispose()
    expect(runtime.getState().disposed).toBe(true)
    expect((await inspectProjectsControllerLock(runtime.root)).state).toBe(
      'free',
    )

    const nextRuntime = new ProjectRuntime({
      herdr: controllable.host,
      paths: { agentDir, env: {} },
      controllerOwner: 'bridge',
    })
    await nextRuntime.start()
    expect(nextRuntime.getState().lock?.owner).toBe('bridge')
    await nextRuntime.dispose()
  })

  test('preserves worktreePath/repoId/baseRef under live snapshot events, handles background errors safely, and serializes concurrent dispose/start', async () => {
    const agentDir = makeTempDir('vela-rt-race-agent-')
    const fakeHome = makeTempDir('vela-rt-race-home-')
    const repo = initGitRepo('rt-race')
    const controllable = createControllableHerdrHost(fakeHome)
    cleanupCallbacks.push(() => controllable.dispose())

    const reportedErrors: Error[] = []
    const runtime = new ProjectRuntime({
      herdr: controllable.host,
      paths: { agentDir, env: {} },
      controllerOwner: 'desktop',
      launchOptions: { home: fakeHome, env: {} },
      onError: (err) => reportedErrors.push(err),
    })
    const events: ProjectRuntimeEvent[] = []
    runtime.subscribe((ev) => events.push(ev))
    await runtime.start()

    const proj = await runtime.createProject({
      name: 'Metadata Safe',
      repos: [
        { id: 'repo-1', path: repo, machine: null, defaultBranch: 'main' },
      ],
    })

    // Blocker #1: Controllable host emits snapshot synchronously inside `client.run()` BEFORE
    // `launcher.ts` persists `threads.json`. Verify `worktreePath`, `repoId`, and `baseRef`
    // survive BOTH launchWorkerThread AND subsequent live snapshot reconciliations!
    const worker = await runtime.launchWorkerThread(proj.slug, {
      title: 'Race protected worker',
      repoId: 'repo-1',
      runSetupScript: false,
    })
    cleanupCallbacks.push(async () => {
      await controllable.host.worktreeService
        .removeWorktree({
          machine: null,
          worktreePath: worker.worktree.worktreePath,
          deleteBranch: true,
          force: true,
        })
        .catch(() => {})
    })

    // Trigger another live snapshot transition right away
    controllable.updateTerminal(worker.terminal.address, {
      turn: 1,
      status: { state: 'done' },
    })
    await runtime.reconcileNow()

    const persistedAfterLaunch = (await runtime.listThreads(proj.slug)).find(
      (t) => t.id === worker.thread.id,
    )!
    expect(persistedAfterLaunch.worktreePath).toBe(worker.worktree.worktreePath)
    expect(persistedAfterLaunch.repoId).toBe('repo-1')
    expect(persistedAfterLaunch.baseRef).toBe('main')
    expect(persistedAfterLaunch.status).toBe('ready_for_review')

    // Blocker #1 for adoptTerminal: `client.label()` emits snapshot synchronously BEFORE persistence!
    const adoptedWt = await controllable.host.worktreeService.createWorktree({
      machine: null,
      repoPath: repo,
      branchName: 'feat/adopt-race',
      baseRef: 'main',
      runSetupScript: false,
    })
    cleanupCallbacks.push(async () => {
      await controllable.host.worktreeService
        .removeWorktree({
          machine: null,
          worktreePath: adoptedWt.worktreePath,
          deleteBranch: true,
          force: true,
        })
        .catch(() => {})
    })
    const standalone = await controllable.host.client.run({
      argv: ['claude'],
      cwd: adoptedWt.worktreePath,
      keep: true,
    })
    const adopted = await runtime.adoptTerminal(proj.slug, standalone.address)
    await runtime.reconcileNow()
    const persistedAdopted = (await runtime.listThreads(proj.slug)).find(
      (t) => t.id === adopted.thread.id,
    )!
    expect(persistedAdopted.worktreePath).toBe(
      physicalPath(adoptedWt.worktreePath),
    )
    expect(persistedAdopted.repoId).toBe('repo-1')
    expect(persistedAdopted.baseRef).toBe('main')

    // Codex P2 #2: Repeated waiting_human -> working -> waiting_human cycles within the SAME turn
    // MUST reset wake dedup when resuming working so Main receives the second approval wake!
    const firstApprovalWake = waitForRuntimeEvent(
      runtime,
      'wake_events',
      (ev) =>
        ev.events.some(
          (w) => w.threadId === adopted.thread.id && w.kind === 'waiting_human',
        ),
    )
    controllable.updateTerminal(adopted.terminal.address, {
      turn: 0,
      status: { state: 'blocked', msg: 'Approve command #1?' },
    })
    await firstApprovalWake

    const resumedWorking = waitForRuntimeEvent(runtime, 'reconciled', (ev) =>
      ev.result.projects.some((p) =>
        p.updatedThreads.some(
          (u) => u.next.id === adopted.thread.id && u.next.status === 'working',
        ),
      ),
    )
    controllable.updateTerminal(adopted.terminal.address, {
      turn: 0,
      status: { state: 'working' },
    })
    await resumedWorking

    const secondApprovalWake = waitForRuntimeEvent(
      runtime,
      'wake_events',
      (ev) =>
        ev.events.some(
          (w) => w.threadId === adopted.thread.id && w.kind === 'waiting_human',
        ),
    )
    controllable.updateTerminal(adopted.terminal.address, {
      turn: 0,
      status: { state: 'blocked', msg: 'Approve command #2?' },
    })
    const secondWakeEvent = await secondApprovalWake
    expect(
      secondWakeEvent.events.find((w) => w.threadId === adopted.thread.id)
        ?.statusMessage,
    ).toBe('Approve command #2?')

    // Blocker #2 & Codex P1/P2 #3: Corrupt sibling project does NOT drop healthy project's
    // wake_events AND surfaces reconcile_error + onError cleanly (awaited via bounded event deadline).
    const brokenProj = await runtime.createProject({ name: 'Broken Sibling' })
    writeFileSync(
      runtime.store.layoutFor(brokenProj.slug).threadsFile,
      '{broken-json',
    )
    const healthyErrorWakeP = waitForRuntimeEvent(
      runtime,
      'wake_events',
      (ev) =>
        ev.events.some(
          (w) => w.threadId === worker.thread.id && w.kind === 'error',
        ),
    )
    const reconcileErrorP = waitForRuntimeEvent(runtime, 'reconcile_error')
    controllable.updateTerminal(worker.terminal.address, {
      status: { state: 'error', msg: 'boom' },
    })
    await Promise.all([healthyErrorWakeP, reconcileErrorP])
    expect(reportedErrors.length).toBeGreaterThanOrEqual(1)
    expect(events.some((e) => e.type === 'reconcile_error')).toBe(true)
    await expect(runtime.reconcileNow()).rejects.toThrow(
      /Failed to reconcile project\(s\)/,
    )

    // Restore valid threads.json and test Blocker #5: concurrent dispose() during in-flight start()
    writeFileSync(runtime.store.layoutFor(brokenProj.slug).threadsFile, '[]\n')
    await runtime.dispose()

    const racingRt = new ProjectRuntime({
      herdr: controllable.host,
      paths: { agentDir, env: {} },
      controllerOwner: 'racing-desktop',
    })
    const startP = racingRt.start().catch(() => null)
    const [d1, d2] = await Promise.all([racingRt.dispose(), racingRt.dispose()])
    expect(d1).toBeUndefined()
    expect(d2).toBeUndefined()
    await startP

    // Immediately after dispose() resolves, lock MUST be unlinked so a fresh controller starts cleanly!
    expect((await inspectProjectsControllerLock(racingRt.root)).state).toBe(
      'free',
    )
    const cleanFollowUp = new ProjectRuntime({
      herdr: controllable.host,
      paths: { agentDir, env: {} },
      controllerOwner: 'clean-followup',
    })
    await cleanFollowUp.start()
    expect(cleanFollowUp.getState().lock?.owner).toBe('clean-followup')
    await cleanFollowUp.dispose()
  })

  test('integrates end-to-end against a real isolated hc daemon (launch, labels, env, --keep exit, and restart reconciliation)', async () => {
    const hcBin = findBinary('hc')
    const velaBin = findBinary('vela')
    if (!hcBin || !velaBin) return

    // Keep temp socket path short (<100 bytes on macOS).
    const isoRoot = mkdtempSync(join('/tmp', 'vhc-'))
    scratchDirs.push(isoRoot)
    const sock = join(isoRoot, 'hc.sock')
    const agentDir = join(isoRoot, 'agent')
    const fakeHome = join(isoRoot, 'home')
    const isoTmp = join(isoRoot, 'tmp')
    mkdirSync(isoTmp, { recursive: true })
    mkdirSync(fakeHome, { recursive: true })
    mkdirSync(agentDir, { recursive: true })
    const realIsoRoot = physicalPath(isoRoot)
    const realHome = physicalPath(fakeHome)
    const realAgentDir = physicalPath(agentDir)
    const realTmp = physicalPath(isoTmp)
    const repo = initGitRepo('hc-live')

    const hcEnv: Record<string, string | undefined> = {
      ...process.env,
      HOME: realHome,
      TERM: 'xterm-256color',
      HC_SOCKET: sock,
      VELA_TEST_ROOT: realIsoRoot,
      VELA_DIR: realAgentDir,
      VELA_AGENT_DIR: realAgentDir,
      VELA_MODEL: 'mock',
      VELA_OFFLINE: '1',
      VELA_SKIP_VERSION_CHECK: '1',
      TMPDIR: realTmp,
      XDG_CONFIG_HOME: join(realIsoRoot, 'cfg'),
      XDG_STATE_HOME: join(realIsoRoot, 'state'),
      XDG_DATA_HOME: join(realIsoRoot, 'data'),
      XDG_RUNTIME_DIR: join(realIsoRoot, 'run'),
    }
    delete hcEnv.VELA_HERDR_SOCKET

    execFileSync(hcBin, ['server', 'start'], { env: hcEnv, encoding: 'utf8' })
    cleanupCallbacks.push(() => {
      try {
        execFileSync(hcBin, ['server', 'stop'], {
          env: hcEnv,
          encoding: 'utf8',
          timeout: 5_000,
        })
      } catch {
        // Already stopped.
      }
    })

    const client = new HerdrClient({
      socketPath: sock,
      env: hcEnv,
      home: realHome,
    })
    const worktreeService = new GitWorktreeService({
      machineExec: (opts) => client.machineExec(opts),
      home: realHome,
      env: hcEnv,
    })
    cleanupCallbacks.push(() => {
      worktreeService.dispose()
      client.stop()
    })

    client.start()
    const connectDeadline = Date.now() + 8_000
    while (
      client.getSnapshot().connection !== 'connected' &&
      Date.now() < connectDeadline
    ) {
      await Bun.sleep(50)
    }
    expect(client.getSnapshot().connection).toBe('connected')

    const herdrHost: ProjectRuntimeHerdrHost = {
      client,
      worktreeService,
      subscribeSnapshot: (listener) => client.subscribe(listener),
    }

    const rt1 = new ProjectRuntime({
      herdr: herdrHost,
      paths: { agentDir: realAgentDir, env: {} },
      controllerOwner: 'desktop-test',
      launchOptions: { home: realHome, env: hcEnv },
    })
    await rt1.start()

    const proj = await rt1.createProject({
      name: 'Live HC Project',
      repos: [{ id: 'r1', path: repo, machine: null, defaultBranch: 'main' }],
      engineDefaults: {
        coordinator: { engine: 'vela' },
        defaultThread: { engine: 'vela' },
      },
    })

    // 1. Launch real Main Coordinator in isolated project cwd
    const main = await rt1.launchMain(proj.slug, {
      engineOverride: { engine: 'vela' },
    })
    const liveMain = await client.get(main.terminal.address)
    expect(liveMain.keep).toBe(true)
    expect(physicalPath(liveMain.cwd)).toBe(
      physicalPath(rt1.store.layoutFor(proj.slug).projectDir),
    )
    expect(liveMain.labels[PROJECT_LABEL_KEY]).toBe(proj.slug)
    expect(liveMain.labels[PROJECT_ROLE_LABEL_KEY]).toBe('main')
    expect(liveMain.labels[PROJECT_THREAD_LABEL_KEY]).toBe(main.threadId)
    expect(liveMain.labels[PROJECT_ID_LABEL_KEY]).toBe(proj.id)
    expect(liveMain.labels['herdr.space']).toBeUndefined()

    // 2. Launch a real headless `--keep` worker in a real worktree using `vela` mock model (no external API)
    const worker = await rt1.launchWorkerThread(proj.slug, {
      title: 'Real HC Worker',
      repoId: 'r1',
      runSetupScript: false,
      engineOverride: { engine: 'vela' },
      initialPrompt: 'hi',
    })
    cleanupCallbacks.push(async () => {
      await worktreeService
        .removeWorktree({
          machine: null,
          worktreePath: worker.worktree.worktreePath,
          deleteBranch: true,
          force: true,
        })
        .catch(() => {})
    })

    // Verify real herdr-core terminal metadata, labels, cwd, and --keep
    const liveTerm = await client.get(worker.terminal.address)
    expect(liveTerm.keep).toBe(true)
    expect(physicalPath(liveTerm.cwd)).toBe(
      physicalPath(worker.worktree.worktreePath),
    )
    expect(liveTerm.labels[PROJECT_LABEL_KEY]).toBe(proj.slug)
    expect(liveTerm.labels[PROJECT_ROLE_LABEL_KEY]).toBe('thread')
    expect(liveTerm.labels[PROJECT_THREAD_LABEL_KEY]).toBe(worker.thread.id)
    expect(liveTerm.labels[PROJECT_ID_LABEL_KEY]).toBe(proj.id)
    expect(liveTerm.labels[PROJECT_GIT_BRANCH_LABEL_KEY]).toBe(
      worker.worktree.branchName,
    )
    expect(liveTerm.labels['herdr.space']).toBeUndefined()

    // 3. Adopt a real standalone Herdr terminal via Move to Project…
    const standalone = await client.run({
      argv: ['vela'],
      cwd: repo,
      keep: true,
    })
    const adopted = await rt1.adoptTerminal(proj.slug, standalone.address, {
      title: 'Adopted Live Terminal',
    })
    const adoptedLive = await client.get(standalone.address)
    expect(adoptedLive.labels[PROJECT_LABEL_KEY]).toBe(proj.slug)
    expect(adoptedLive.labels[PROJECT_ROLE_LABEL_KEY]).toBe('thread')
    expect(adoptedLive.labels[PROJECT_THREAD_LABEL_KEY]).toBe(adopted.thread.id)
    expect(adopted.thread.repoId).toBe('r1')

    // 4. Stop rt1, kill the real worker while offline (--keep retains finished record in hc!), then boot rt2!
    await rt1.dispose()
    await client.kill(worker.terminal.address)

    const waitFinishedDeadline = Date.now() + 8_000
    while (Date.now() < waitFinishedDeadline) {
      const snapTerm = client
        .getSnapshot()
        .terminals.find((t) => t.address === worker.terminal.address)
      if (snapTerm?.state === 'finished') break
      await Bun.sleep(50)
    }
    expect(
      client
        .getSnapshot()
        .terminals.find((t) => t.address === worker.terminal.address)?.state,
    ).toBe('finished')

    // Give spawned `vela` Main enough time to complete startup so any env/isolation crash would surface.
    await Bun.sleep(900)

    // Second controller starts up, re-acquires lock, and reconciles the offline kill cleanly!
    const rt2 = new ProjectRuntime({
      herdr: herdrHost,
      paths: { agentDir: realAgentDir, env: {} },
      controllerOwner: 'bridge-test',
      launchOptions: { home: realHome, env: hcEnv },
    })
    const startupReconcile = await rt2.start()
    expect(startupReconcile).not.toBeNull()
    const projDiff = startupReconcile!.projects.find(
      (p) => p.projectSlug === proj.slug,
    )
    expect(projDiff).toBeDefined()
    expect(projDiff!.mainStatus).toBe('live')
    const workerWake = projDiff!.wakeEvents.find(
      (w) => w.threadId === worker.thread.id,
    )
    expect(workerWake).toBeDefined()
    expect(workerWake!.kind).toBe('error')

    await rt2.dispose()
    expect(existsSync(rt2.root.agentDir)).toBe(true)
  }, 25_000)

  test('composes C2 orchestration end-to-end (propose/startAll, batched Main wakes, Ask 409, Handoff Main, silent routine, Auto-Sleep wake)', async () => {
    const agentDir = makeTempDir('vela-rt-c2-agent-')
    const fakeHome = makeTempDir('vela-rt-c2-home-')
    const repo = initGitRepo('rt-c2')
    const controllable = createControllableHerdrHost(fakeHome)
    cleanupCallbacks.push(() => controllable.dispose())

    const sentToMain: Array<{ terminal: string; text: string }> = []
    controllable.host.client.send = async (terminal, text) => {
      sentToMain.push({ terminal, text })
      return { turn: 1, started: true, status: 'working' }
    }
    controllable.host.client.rm = async (address) => {
      controllable.terminals.delete(address)
    }

    const runtime = new ProjectRuntime({
      herdr: {
        ...controllable.host,
        approval: {
          async getApproval(address) {
            const t = controllable.terminals.get(address)
            if (t?.status?.state !== 'blocked') return null
            return {
              address,
              foregroundPid: t.pid,
              turn: t.turn,
              statusKind: 'permission',
              observedAtMs: Date.now(),
              promptKey: `pk:${t.status.msg ?? 'ask'}`,
              parsed: {
                kind: 'permission',
                mode: 'numbered',
                title: t.status.msg ?? 'Approve command?',
                screen: `${t.status.msg ?? 'Approve command?'}\n1. Allow\n2. Deny`,
                options: [
                  { label: 'Allow', number: '1', keys: ['1', 'enter'] },
                  { label: 'Deny', number: '2', keys: ['2', 'enter'] },
                ],
              },
            }
          },
          async resolveApproval() {
            return { ok: true, via: 'automatic_input' }
          },
        },
      },
      paths: { agentDir, env: {} },
      controllerOwner: 'c2-e2e',
      launchOptions: { home: fakeHome, env: {} },
      wakeBatchWindowMs: 35,
      notificationOptions: { coalesceWindowMs: 25 },
      routinePollIntervalMs: 0,
      sleepPolicyOptions: { sweepIntervalMs: 0, doneIdleMs: 0 },
    })

    const events: ProjectRuntimeEvent[] = []
    runtime.subscribe((ev) => events.push(ev))
    await runtime.start()

    const proj = await runtime.createProject({
      name: 'C2 Integrated',
      goal: 'End-to-end orchestration check',
      repos: [{ id: 'r1', path: repo, machine: null, defaultBranch: 'main' }],
    })
    await runtime.store.writeInstructions(proj.slug, 'Never skip tests.')
    const main = await runtime.launchMain(proj.slug)

    // Propose & batch-start 2 threads in parallel
    const prop = await runtime.proposeThreads(proj.slug, [
      { title: 'Backend Slice', repoId: 'r1' },
      { title: 'Tests Slice', repoId: 'r1' },
    ])
    const batch = await runtime.startAllProposedThreads(proj.slug, prop.id, {
      runSetupScript: false,
    })
    for (const launched of batch.started) {
      cleanupCallbacks.push(async () => {
        await controllable.host.worktreeService
          .removeWorktree({
            machine: null,
            worktreePath: launched.worktree.worktreePath,
            deleteBranch: true,
            force: true,
          })
          .catch(() => {})
      })
    }
    expect(batch.started).toHaveLength(2)

    const [tA, tB] = batch.started
    // Trigger waiting_human + completed concurrently -> coalesced into 1 Main wake + 1 Project notification!
    controllable.updateTerminal(tA!.terminal.address, {
      status: { state: 'blocked', msg: 'Run bun test?' },
    })
    controllable.updateTerminal(tB!.terminal.address, {
      state: 'finished',
      exit_code: 0,
      status: { state: 'done', msg: 'PR #1234 opened' },
    })

    const deadline = Date.now() + 2_000
    while (
      (sentToMain.length === 0 ||
        !events.some((e) => e.type === 'project_notification')) &&
      Date.now() < deadline
    ) {
      await Bun.sleep(15)
    }

    expect(sentToMain).toHaveLength(1)
    expect(sentToMain[0]!.terminal).toBe(main.terminal.address)
    expect(sentToMain[0]!.text).toContain(`[[thread:${tA!.thread.id}]]`)
    expect(sentToMain[0]!.text).toContain(`[[thread:${tB!.thread.id}]]`)
    expect(
      events.some(
        (e) => e.type === 'project_notification' && e.notification.count === 2,
      ),
    ).toBe(true)

    // Ask 409 lock rejects stale fingerprint then succeeds on fresh fingerprint
    const approval = await runtime.getThreadApproval(proj.slug, tA!.thread.id)
    expect(approval).not.toBeNull()
    await expect(
      runtime.resolveThreadApproval(proj.slug, tA!.thread.id, {
        expectedVersion: approval!.version,
        promptFingerprint: 'sha256:stale-fingerprint',
        action: { kind: 'select', optionIndex: 0 },
      }),
    ).rejects.toMatchObject({ status: 409 })
    const approved = await runtime.resolveThreadApproval(
      proj.slug,
      tA!.thread.id,
      {
        expectedVersion: approval!.version,
        promptFingerprint: approval!.promptFingerprint,
        action: { kind: 'select', optionIndex: 0 },
      },
    )
    expect(approved.ok).toBe(true)

    // Handoff Main switches engine and archives previous Main read-only
    const handedOff = await runtime.handoffMain(proj.slug, {
      engine: 'codex',
      reason: 'Context compaction handoff',
    })
    expect(handedOff.launched.engine).toBe('codex')
    expect(handedOff.previousMain?.readOnly).toBe(true)
    expect(handedOff.bootstrapMessage).toContain('Never skip tests.')
    expect(handedOff.bootstrapMessage).toContain('## Active work')

    // Routine `(no output)` stays completely silent
    await runtime.store.upsertRoutine(proj.slug, {
      id: 'rtn_quiet',
      name: 'Quiet Check',
      prompt: 'Check status',
      enabled: true,
      trigger: { kind: 'webhook', event: 'push', repo: 'glows777/Vela' },
      createdAt: Date.now(),
      updatedAt: Date.now(),
    })
    runtime.setRoutineExecutor(async () => '(no output)')
    const sentBeforeRoutine = sentToMain.length
    const runs = await runtime.handleGitHubWebhook({
      event: 'push',
      repo: 'glows777/Vela',
    })
    expect(runs).toHaveLength(1)
    expect(runs[0]!.silent).toBe(true)
    await runtime.flushPendingWakes(proj.slug)
    expect(sentToMain.length).toBe(sentBeforeRoutine)

    // Resolve thread + 0-PTY reclaim + O(1) wake via persisted H2 vela.session
    const sessId = '99999999-aaaa-4bbb-8ccc-dddddddddddd'
    await controllable.host.client.label(tB!.terminal.address, {
      'vela.session': `claude:id:${sessId}`,
    })
    await runtime.resolveThread(proj.slug, tB!.thread.id)
    const slept = await runtime.sleepThread(proj.slug, tB!.thread.id, {
      manual: true,
      reclaimZeroPty: true,
    })
    expect(slept.slept).toBe(true)
    expect(controllable.terminals.has(tB!.terminal.address)).toBe(false)

    const woken = await runtime.wakeThread(proj.slug, tB!.thread.id)
    expect(woken.woken).toBe(true)
    if (woken.woken) {
      expect(woken.mode).toBe('zero_pty_resume')
      expect(woken.terminal.argv[0]).toBe('claude')
      expect(woken.terminal.argv.slice(-2)).toEqual(['--resume', sessId])
    }

    await runtime.dispose()
  })
})
