import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { stopDaemon } from '../../../../packages/vela/src/daemon/launcher.ts'
import {
  isPidAlive,
  readPidRecord,
} from '../../../../packages/vela/src/daemon/probe.ts'
import { startIsolatedHerdrCore } from '../../../../test/support/isolated-herdr.ts'
import { HerdrClient } from '../../src/main/herdr/client.ts'
import {
  VELA_PROJECT_MAIN_CONTEXT,
  VELA_PROJECT_THREAD_CONTEXT,
} from '../../src/main/herdr/host-context.ts'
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

const REPO_CLI_MAIN = resolve(
  import.meta.dir,
  '../../../../packages/vela/src/cli/main.ts',
)

afterEach(async () => {
  let firstError: unknown
  while (cleanupCallbacks.length > 0) {
    const fn = cleanupCallbacks.pop()!
    try {
      await fn()
    } catch (error) {
      firstError ??= error
    }
  }
  while (scratchDirs.length > 0) {
    rmSync(scratchDirs.pop()!, { recursive: true, force: true })
  }
  if (firstError) throw firstError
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
      runtime.store.layoutFor(proj.slug).workspaceDir,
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
    const repo = initGitRepo('hc-live')
    // Use a checkout-local `vela` shim so live tests exercise this checkout's CLI
    // rather than host `~/.local/bin/vela` (`/Applications/Vela.app`).
    const shimDir = makeTempDir('vela-cli-shim-')
    const shimPath = join(shimDir, 'vela')
    writeFileSync(
      shimPath,
      `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} --no-env-file ${JSON.stringify(REPO_CLI_MAIN)} "$@"\n`,
      'utf8',
    )
    chmodSync(shimPath, 0o755)

    // Keep `realAgentDir` separate from `isoHc.root` (still inside VELA_TEST_ROOT/tmp)
    // and delete it only after `stopDaemon` succeeds so `releaseLegacy` retains intact
    // `daemon.pid`/`daemon.owner` metadata if daemon teardown fails.
    const realAgentDir = mkdtempSync(join(tmpdir(), 'vela-rt-live-agent-'))
    const isoHc = await startIsolatedHerdrCore({
      prefix: 'rt-hc-',
      explicitSocket: true,
      createdAt: import.meta.path,
      envForRoot: ({ root }) => ({
        PATH: `${shimDir}:${process.env.PATH ?? ''}`,
        TERM: 'xterm-256color',
        VELA_TEST_ROOT: process.env.VELA_TEST_ROOT ?? root,
        VELA_DIR: realAgentDir,
        VELA_AGENT_DIR: realAgentDir,
        VELA_MODEL: 'mock',
        VELA_OFFLINE: '1',
        VELA_SKIP_VERSION_CHECK: '1',
      }),
    })
    if (!isoHc) {
      rmSync(realAgentDir, { recursive: true, force: true })
      return
    }

    const realHome = isoHc.home
    const hcEnv = isoHc.env
    const sock = isoHc.socketPath

    // Teardown order (LIFO):
    // 1. Dispose runtimes + kill/remove all terminals (including `--keep` main/standalone)
    //    so no TUI can respawn the Vela daemon during shutdown.
    // 2. Wait for any in-flight `vela daemon run` launch to settle, stop it, verify exit,
    //    and remove `realAgentDir` only after verified shutdown.
    // 3. Stop isolated `hc` daemon, verify PID exit + socket gone, remove `isoHc.root`.
    cleanupCallbacks.push(async () => {
      await isoHc.stop()
    })
    cleanupCallbacks.push(async () => {
      const lockPath = join(realAgentDir, 'daemon.lock')
      const ownerPath = join(realAgentDir, 'daemon.owner')
      const pidPath = join(realAgentDir, 'daemon.pid')
      const settleDeadline = Date.now() + 3_000
      while (
        (existsSync(lockPath) ||
          (existsSync(ownerPath) && !existsSync(pidPath))) &&
        Date.now() < settleDeadline
      ) {
        await Bun.sleep(25)
      }
      const beforePid = readPidRecord(pidPath)?.pid
      await stopDaemon({
        agentDir: realAgentDir,
        hostEnv: {},
        timeoutMs: 5_000,
      })
      if (beforePid && beforePid > 1) {
        expect(isPidAlive(beforePid)).toBe(false)
      }
      rmSync(realAgentDir, { recursive: true, force: true })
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
    cleanupCallbacks.push(async () => {
      worktreeService.dispose()
      client.stop()
      await isoHc.killAllTerminals()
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
    cleanupCallbacks.push(() => rt1.dispose())
    await rt1.start()

    const proj = await rt1.createProject({
      name: 'Live HC Project',
      repos: [{ id: 'r1', path: repo, machine: null, defaultBranch: 'main' }],
      engineDefaults: {
        coordinator: { engine: 'vela' },
        defaultThread: { engine: 'vela' },
      },
    })
    await rt1.store.writeInstructions(
      proj.slug,
      'LIVE_HC_INSTRUCTIONS_STAY_ON_DISK',
    )

    // 1. Launch real Main Coordinator in isolated project cwd
    const main = await rt1.launchMain(proj.slug, {
      engineOverride: { engine: 'vela' },
    })
    const liveMain = await client.get(main.terminal.address)
    expect(liveMain.keep).toBe(true)
    expect(physicalPath(liveMain.cwd)).toBe(
      physicalPath(rt1.store.layoutFor(proj.slug).workspaceDir),
    )
    expect(liveMain.argv).toContain('--append-system-prompt')
    expect(liveMain.argv.join(' ')).toContain('role-prompt.md')
    expect(liveMain.argv).toContain('-e')
    expect(liveMain.argv.join(' ')).toContain('mcp.ts')
    expect(liveMain.argv).not.toContain(VELA_PROJECT_THREAD_CONTEXT)
    expect(liveMain.argv.join(' ')).not.toContain(
      'LIVE_HC_INSTRUCTIONS_STAY_ON_DISK',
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
    expect(liveTerm.argv).toContain('--append-system-prompt')
    expect(liveTerm.argv.join(' ')).toContain('role-prompt.md')
    expect(liveTerm.argv).toContain('-e')
    expect(liveTerm.argv.join(' ')).toContain('mcp.ts')
    expect(liveTerm.argv).not.toContain(VELA_PROJECT_MAIN_CONTEXT)
    expect(liveTerm.argv.join(' ')).not.toContain(
      'LIVE_HC_INSTRUCTIONS_STAY_ON_DISK',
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
    expect(adoptedLive.argv).not.toContain(VELA_PROJECT_MAIN_CONTEXT)
    expect(adoptedLive.argv).not.toContain(VELA_PROJECT_THREAD_CONTEXT)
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
    cleanupCallbacks.push(() => rt2.dispose())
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

  test('emits thread_launched once per thread and strictly before proposal_updated across startAllProposedThreads, startProposedThread, and launchWorkerThread', async () => {
    const agentDir = makeTempDir('vela-rt-order-agent-')
    const fakeHome = makeTempDir('vela-rt-order-home-')
    const repo = initGitRepo('rt-order')
    const controllable = createControllableHerdrHost(fakeHome)
    cleanupCallbacks.push(() => controllable.dispose())

    const runtime = new ProjectRuntime({
      herdr: controllable.host,
      paths: { agentDir, env: {} },
      controllerOwner: 'desktop',
      launchOptions: { home: fakeHome, env: {} },
      v3Options: { mcpServer: { enabled: false } },
    })
    cleanupCallbacks.push(() => runtime.dispose())
    await runtime.start()

    const proj = await runtime.createProject({
      name: 'Event Order',
      repos: [{ id: 'r1', path: repo, machine: null, defaultBranch: 'main' }],
    })
    const events: string[] = []
    runtime.subscribe((ev) => {
      if (ev.type === 'thread_launched') {
        events.push(`thread_launched:${ev.result.thread.title}`)
      } else if (ev.type === 'proposal_updated') {
        events.push(`proposal_updated:${ev.proposal.status}`)
      }
    })

    const prop = await runtime.proposeThreads(proj.slug, [
      { id: 'rt-1', title: 'Open Me', repoId: 'r1' },
      { id: 'rt-2', title: 'Immediate Alpha', repoId: 'r1' },
    ])
    const batch = await runtime.startAllProposedThreads(proj.slug, prop.id, {
      runSetupScript: false,
    })
    for (const launched of batch.started) {
      cleanupCallbacks.push(() =>
        controllable.host.worktreeService
          .removeWorktree({
            machine: null,
            worktreePath: launched.worktree.worktreePath,
            deleteBranch: true,
            force: true,
          })
          .catch(() => {}),
      )
    }
    expect(events).toEqual([
      'thread_launched:Open Me',
      'thread_launched:Immediate Alpha',
      'proposal_updated:resolved',
    ])

    events.length = 0
    const prop2 = await runtime.proposeThreads(proj.slug, [
      { id: 'rt-single', title: 'Single Row', repoId: 'r1' },
    ])
    const single = await runtime.startProposedThread(
      proj.slug,
      prop2.id,
      'rt-single',
      { runSetupScript: false },
    )
    cleanupCallbacks.push(() =>
      controllable.host.worktreeService
        .removeWorktree({
          machine: null,
          worktreePath: single.launched.worktree.worktreePath,
          deleteBranch: true,
          force: true,
        })
        .catch(() => {}),
    )
    expect(events).toEqual([
      'thread_launched:Single Row',
      'proposal_updated:resolved',
    ])

    events.length = 0
    const spawned = await runtime.launchWorkerThread(proj.slug, {
      title: 'Direct Worker',
      repoId: 'r1',
      runSetupScript: false,
    })
    cleanupCallbacks.push(() =>
      controllable.host.worktreeService
        .removeWorktree({
          machine: null,
          worktreePath: spawned.worktree.worktreePath,
          deleteBranch: true,
          force: true,
        })
        .catch(() => {}),
    )
    expect(events).toEqual(['thread_launched:Direct Worker'])
  })
})
