/**
 * Project Auto-Sleep policy predicates & instant `O(1)` wake lease hooks,
 * backed by the shared `terminal-lifecycle` sleep/wake runner.
 */

import type { HerdrSnapshot, HerdrTerminal } from '../../shared/herdr.ts'
import {
  PROJECT_ID_LABEL_KEY,
  PROJECT_LABEL_KEY,
  PROJECT_ROLE_LABEL_KEY,
  PROJECT_THREAD_LABEL_KEY,
  type ProjectRecord,
  type ProjectThreadRef,
} from '../../shared/projects.ts'
import {
  type HerdrLaunchOptions,
  launchHerdrTerminal,
} from '../herdr/launch.ts'
import {
  CoalescedOpTracker,
  evaluateSleepPreconditions,
  executeBackendOrZeroPtySleep,
  launchViaLifecycleOrFallback,
  type ManagedTerminalLifecycle,
  normalizeSleepBackend,
  PendingWakeOverlayTracker,
  PeriodicSweepController,
  resolveTerminalSnapshotOrGet,
  runBoundedSleepSweep,
  runWithRollback,
  SleepActivityLedger,
  type UniformSleepBackend,
  wakeSleepingTerminalWithEnv,
} from '../herdr/terminal-lifecycle/index.ts'
import type { GitWorktreeService } from '../herdr/worktree-service.ts'
import type { ManagedTrustPolicy } from '../herdr/worktree-trust.ts'
import type {
  ProjectHerdrClient,
  ProjectMcpSessionProvider,
} from './launcher.ts'
import {
  attachProjectSessionBundleToArgv,
  buildProjectWakeEnv,
} from './launcher-argv.ts'
import type { MaterializedProjectSessionBundle } from './session-bundle.ts'
import type { ProjectStore } from './store.ts'
import {
  applyThreadWakePatch,
  buildProjectThreadLabels,
  buildZeroPtyWakeLaunchSpec,
  ensureWakeWorktreeReady,
  isTerminalActiveForProjectSleep,
  type ProjectSessionBindingLookup,
  type ProjectSessionIdentityResolver,
  parseSessionLabelIdentity,
  reclaimProjectTerminalForSleep,
  reclaimProjectTerminalZeroPty,
  requireProjectThread,
  resolveAndWriteThroughIdentity,
  resolveProjectTerminalIdentity,
  resolveProjectThreadWakeTrustPolicy,
  resolveSleepingProjectEngine,
  type ThreadWakePatch,
} from './thread-status.ts'

const VELA_SESSION_LABEL_KEY = 'vela.session'
const DEFAULT_DONE_IDLE_MS = 5 * 60_000
const DEFAULT_SWEEP_INTERVAL_MS = 60_000
const DEFAULT_MAX_SLEEP_PER_SWEEP = 4

export type ProjectSleepServiceAdapter = UniformSleepBackend

export type ProjectSleepThreadResult = {
  projectSlug: string
  threadId: string
  terminalAddress: string
} & (
  | { slept: true; sessionLabel: string; mode: 'sleep_service' | 'zero_pty' }
  | { slept: false; reason: string }
)

export type ProjectWakeThreadResult =
  | {
      woken: true
      mode: 'already_live' | 'sleep_service' | 'zero_pty_resume'
      thread: ProjectThreadRef
      terminal: HerdrTerminal
    }
  | { woken: false; reason: string }

export type ProjectSleepSweepResult = {
  slept: ProjectSleepThreadResult[]
  skipped: Array<{ projectSlug: string; threadId: string; reason: string }>
}

export type ProjectSleepPolicyEvent =
  | {
      type: 'thread_slept'
      result: Extract<ProjectSleepThreadResult, { slept: true }>
    }
  | {
      type: 'thread_woken'
      projectSlug: string
      result: Extract<ProjectWakeThreadResult, { woken: true }>
    }

export type ProjectSleepPolicyOptions = {
  store: ProjectStore
  herdrClient: ProjectHerdrClient
  worktreeService: GitWorktreeService
  terminalLifecycle?: ManagedTerminalLifecycle | null
  sleepService?: ProjectSleepServiceAdapter | null
  launchOptions?: Omit<HerdrLaunchOptions, 'worktreeService'>
  getDefaultBypassPermissions?: () => boolean
  getDefaultInjectHostContext?: () => boolean
  mcpSessionProvider?: ProjectMcpSessionProvider | null
  onRevokeThreadTokens?: (projectSlug: string, threadId: string) => void
  onRevokeMainTokens?: (projectSlug: string) => void
  serializeMainWake?: <T>(fn: () => Promise<T>) => Promise<T>
  resolveActiveBinding?: ProjectSessionBindingLookup | null
  resolveSessionIdentity?: ProjectSessionIdentityResolver | null
  persistedSessionLabels?: Set<string>
  isTerminalViewed?: (address: string) => boolean
  checkOngoingBeforeSleep?: (address: string) => Promise<boolean>
  checkActiveSubagentsBeforeSleep?: (address: string) => Promise<boolean>
  doneIdleMs?: number
  idleThreadMs?: number
  sweepIntervalMs?: number
  maxSleepPerSweep?: number
  now?: () => number
  onEvent?: (event: ProjectSleepPolicyEvent) => void
}

type WakeEnvTarget = {
  project: ProjectRecord
  threadId: string
  role: 'main' | 'thread'
  engine?: ProjectThreadRef['engine']
  machine?: string | null
}

/**
 * Policy coordinator supplying Project eligibility predicates and wake lease
 * hooks on top of the shared `terminal-lifecycle` sleep/wake runner.
 */
export class ProjectSleepPolicy {
  private readonly opts: ProjectSleepPolicyOptions
  private readonly store: ProjectStore
  private readonly herdrClient: ProjectHerdrClient
  private readonly lifecycle: ManagedTerminalLifecycle | null
  private readonly backend: UniformSleepBackend | null
  private resolveSessionIdentity: ProjectSessionIdentityResolver | null
  private readonly now: () => number
  private readonly activity = new SleepActivityLedger()
  private readonly sweeper = new PeriodicSweepController()
  private readonly mainWakes = new CoalescedOpTracker<string | null>()
  private readonly threadWakes =
    new CoalescedOpTracker<ProjectWakeThreadResult>()
  private readonly pendingWakeOverlays: PendingWakeOverlayTracker

  constructor(options: ProjectSleepPolicyOptions) {
    this.opts = options
    this.store = options.store
    this.herdrClient = options.herdrClient
    this.lifecycle = options.terminalLifecycle ?? null
    this.backend = normalizeSleepBackend(
      options.terminalLifecycle,
      options.sleepService,
    )
    this.resolveSessionIdentity = options.resolveSessionIdentity ?? null
    this.now = options.now ?? Date.now
    this.pendingWakeOverlays = new PendingWakeOverlayTracker(this.now)
  }

  setSessionIdentityResolver(
    resolver: ProjectSessionIdentityResolver | null,
  ): void {
    this.resolveSessionIdentity = resolver
  }

  start(): void {
    const ms = Math.max(
      0,
      this.opts.sweepIntervalMs ?? DEFAULT_SWEEP_INTERVAL_MS,
    )
    this.sweeper.start(ms, () => this.sweepIdleThreads())
  }

  dispose(): void {
    this.sweeper.dispose()
    this.activity.clear()
    this.mainWakes.clear()
    this.threadWakes.clear()
    this.pendingWakeOverlays.clear()
  }

  isTerminalSleeping(address: string): boolean {
    return Boolean(
      this.backend?.isSleeping(address) ||
        this.herdrClient.getSnapshot().sleeping?.[address],
    )
  }

  forgetSleepingTerminal(address: string): void {
    this.backend?.forgetTerminal?.(address)
  }

  async sleepTerminalIfPossible(address: string): Promise<boolean> {
    if (!this.backend || this.isTerminalSleeping(address)) return false
    const res = await this.backend
      .sleepTerminal(address, { manual: true })
      .catch(() => null)
    return Boolean(res?.slept)
  }

  touchActivity(address: string, atMs = this.now()): void {
    if (this.sweeper.isDisposed()) return
    this.activity.touch(address, atMs)
    this.backend?.touchActivity?.(address)
  }

  observeSnapshot(snapshot: HerdrSnapshot): void {
    if (this.sweeper.isDisposed() || snapshot.connection !== 'connected') return
    this.pendingWakeOverlays.observeSnapshot(snapshot)
    this.activity.observeSnapshot(snapshot, this.now(), {
      filter: (term) => Boolean(term.labels[PROJECT_LABEL_KEY]?.trim()),
      includeOngoingAsActive: true,
    })
  }

  augmentReconcileSnapshot(snapshot: HerdrSnapshot): HerdrSnapshot {
    return this.pendingWakeOverlays.augmentSnapshot(snapshot)
  }

  private alreadyLive(
    thread: ProjectThreadRef,
    terminal: HerdrTerminal,
  ): ProjectWakeThreadResult {
    this.touchActivity(terminal.address)
    return { woken: true, mode: 'already_live', thread, terminal }
  }

  private async prepareWakeEnv(target: WakeEnvTarget) {
    let bundle: MaterializedProjectSessionBundle | null = null
    const env = await buildProjectWakeEnv({
      ...target,
      agentDir: this.store.root.agentDir,
      mcpSessionProvider: this.opts.mcpSessionProvider ?? null,
      machineExec: this.herdrClient.machineExec?.bind(this.herdrClient),
      injectHostContext: this.opts.getDefaultInjectHostContext?.(),
      home: this.opts.launchOptions?.home,
      env: this.opts.launchOptions?.env,
      onBundleReady: (b) => {
        bundle = b
      },
      now: this.now,
    })
    return { env, bundle }
  }

  private async wakeSleepingWithOverlay(params: {
    wakeKey: string
    addr: string
    sourceTerminal: HerdrTerminal | null
    labels: Record<string, string>
    managedTrustPolicy?: ManagedTrustPolicy
    target: WakeEnvTarget
    rollback: () => void
    ensureLabels: (term: HerdrTerminal) => Promise<HerdrTerminal>
  }) {
    this.pendingWakeOverlays.begin(
      params.wakeKey,
      params.addr,
      params.sourceTerminal,
      params.labels,
    )
    try {
      const wakeRes = await wakeSleepingTerminalWithEnv({
        address: params.addr,
        backend: this.backend!,
        rollback: params.rollback,
        labels: params.labels,
        managedTrustPolicy: params.managedTrustPolicy,
        prepareEnv: () => this.prepareWakeEnv(params.target),
        attachBundleToArgv: attachProjectSessionBundleToArgv,
        afterWake: async (term) => {
          const relabeled = await params.ensureLabels(term)
          this.pendingWakeOverlays.markWoken(params.wakeKey, relabeled)
          return relabeled
        },
      })
      if (!wakeRes.woken) this.pendingWakeOverlays.abort(params.wakeKey)
      return wakeRes
    } catch (error) {
      this.pendingWakeOverlays.abort(params.wakeKey)
      throw error
    }
  }

  private async patchThreadRecord(
    slug: string,
    threadId: string,
    patch: ThreadWakePatch,
    required = false,
  ): Promise<ProjectThreadRef | null> {
    const updated = await this.store.mutateThreads(slug, (existing) => {
      const idx = existing.findIndex((item) => item.id === threadId)
      if (idx < 0) return { result: null }
      const nextThread = applyThreadWakePatch(existing[idx]!, patch, this.now())
      if (!nextThread) return { result: existing[idx]! }
      const next = [...existing]
      next[idx] = nextThread
      return { next, result: nextThread }
    })
    if (required && !updated) {
      throw new Error(
        `Thread "${threadId}" vanished while updating wake address.`,
      )
    }
    return updated
  }

  private async completeThreadWake(
    project: ProjectRecord,
    threadId: string,
    terminal: HerdrTerminal,
    mode: 'sleep_service' | 'zero_pty_resume',
    sessionLabel?: string,
    afterPersist?: () => Promise<void>,
  ): Promise<Extract<ProjectWakeThreadResult, { woken: true }>> {
    const thread = (await this.patchThreadRecord(
      project.slug,
      threadId,
      { terminalAddress: terminal.address, sessionLabel },
      true,
    ))!
    await afterPersist?.()
    this.touchActivity(terminal.address)
    const result = { woken: true as const, mode, thread, terminal }
    this.opts.onEvent?.({
      type: 'thread_woken',
      projectSlug: project.slug,
      result,
    })
    return result
  }

  async sleepThread(
    slug: string,
    threadId: string,
    options?: { manual?: boolean; reclaimZeroPty?: boolean },
  ): Promise<ProjectSleepThreadResult> {
    const { project, thread } = await requireProjectThread(
      this.store,
      slug,
      threadId,
    )
    const addr = thread.terminalAddress
    const skip = (reason: string): ProjectSleepThreadResult => ({
      slept: false,
      projectSlug: project.slug,
      threadId,
      terminalAddress: addr,
      reason,
    })
    if (
      !options?.manual &&
      (thread.status === 'working' || thread.status === 'waiting_human')
    ) {
      return skip('thread_active')
    }

    const snapshot = this.herdrClient.getSnapshot()
    const terminal = await resolveTerminalSnapshotOrGet(
      this.herdrClient,
      addr,
      { snapshot },
    )
    const isRemote = Boolean(terminal && terminal.machine !== null)
    if (isRemote && !(options?.reclaimZeroPty && thread.status === 'done')) {
      return skip('remote')
    }

    const preconditionError = await evaluateSleepPreconditions({
      address: addr,
      terminal,
      snapshot,
      manual: options?.manual,
      isViewed: this.opts.isTerminalViewed,
      checkOngoingBeforeSleep: this.opts.checkOngoingBeforeSleep,
      checkActiveSubagentsBeforeSleep:
        this.opts.checkActiveSubagentsBeforeSleep,
    })
    if (preconditionError) return skip(preconditionError)

    const resolvedIdentity = terminal
      ? await resolveAndWriteThroughIdentity(terminal, {
          resolveActiveBinding: this.opts.resolveActiveBinding ?? undefined,
          resolveSessionIdentity: this.resolveSessionIdentity ?? undefined,
          labelTerminal: (target, labels) =>
            this.herdrClient.label(target, labels),
          persistedSessionLabels: this.opts.persistedSessionLabels,
        })
      : parseSessionLabelIdentity(thread.sessionLabel)
    const sessionLabel =
      resolvedIdentity?.sessionLabel ?? thread.sessionLabel?.trim()
    if (!sessionLabel) return skip('no_session')
    await this.patchThreadRecord(project.slug, thread.id, { sessionLabel })

    const outcome = await executeBackendOrZeroPtySleep({
      address: addr,
      terminal,
      isRemote,
      backend: this.backend,
      manualBackendSleep: options?.manual === true || thread.status === 'done',
      reclaimZeroPty: options?.reclaimZeroPty === true,
      reclaimTerminal: () =>
        reclaimProjectTerminalForSleep(
          this.herdrClient,
          addr,
          terminal!,
          isRemote,
        ),
    })
    if (!outcome.ok) return skip(outcome.reason)

    const result = {
      slept: true as const,
      projectSlug: project.slug,
      threadId,
      terminalAddress: addr,
      sessionLabel,
      mode: outcome.mode,
    }
    this.opts.onRevokeThreadTokens?.(project.slug, threadId)
    this.opts.onEvent?.({ type: 'thread_slept', result })
    return result
  }

  sweepIdleThreads(): Promise<ProjectSleepSweepResult> {
    const empty: ProjectSleepSweepResult = { slept: [], skipped: [] }
    return this.sweeper.runExclusive(empty, async () => {
      const snapshot = this.herdrClient.getSnapshot()
      if (snapshot.connection !== 'connected') return empty
      const nowMs = this.now()
      const byAddr = new Map(snapshot.terminals.map((t) => [t.address, t]))
      const idleMs = Math.max(0, this.opts.doneIdleMs ?? DEFAULT_DONE_IDLE_MS)
      const items: Array<{ projectSlug: string; thread: ProjectThreadRef }> = []
      for (const p of await this.store.listProjects({
        includeArchived: false,
      })) {
        if (!p.autoSleepIdleThreads) continue
        for (const thread of await this.store.listThreads(p.slug)) {
          if (thread.status !== 'done') continue
          const addr = thread.terminalAddress
          const term = byAddr.get(addr)
          if (
            this.isTerminalSleeping(addr) ||
            term?.state !== 'live' ||
            isTerminalActiveForProjectSleep(snapshot, term)
          ) {
            continue
          }
          const last = Math.max(
            this.activity.get(addr),
            term.status_ms ?? 0,
            term.created_ms ?? 0,
            thread.updatedAt,
          )
          if (nowMs - last >= idleMs) {
            items.push({ projectSlug: p.slug, thread })
          }
        }
      }
      const { slept, skipped } = await runBoundedSleepSweep({
        items,
        maxSleep: Math.max(
          1,
          this.opts.maxSleepPerSweep ?? DEFAULT_MAX_SLEEP_PER_SWEEP,
        ),
        shouldStop: () => this.sweeper.isDisposed(),
        attempt: ({ projectSlug, thread }) =>
          this.sleepThread(projectSlug, thread.id, {
            reclaimZeroPty: thread.machine !== null,
          }),
      })
      return {
        slept,
        skipped: skipped.map(({ item, outcome }) => ({
          projectSlug: item.projectSlug,
          threadId: item.thread.id,
          reason: outcome.reason,
        })),
      }
    })
  }

  wakeThread(slug: string, threadId: string): Promise<ProjectWakeThreadResult> {
    return this.threadWakes.run(`${slug}\0${threadId}`, () =>
      this.performWakeThread(slug, threadId),
    )
  }

  private async performWakeThread(
    slug: string,
    threadId: string,
  ): Promise<ProjectWakeThreadResult> {
    const { project, thread } = await requireProjectThread(
      this.store,
      slug,
      threadId,
    )
    const addr = thread.terminalAddress
    const currentTerm = await resolveTerminalSnapshotOrGet(
      this.herdrClient,
      addr,
      { snapshot: this.herdrClient.getSnapshot() },
    )
    const isSleeping = Boolean(this.backend && this.isTerminalSleeping(addr))
    if (
      !isSleeping &&
      currentTerm?.state === 'live' &&
      thread.worktreeCleanedAt === undefined
    ) {
      return this.alreadyLive(thread, currentTerm)
    }

    const matchedRepoPath = thread.repoId
      ? project.repos.find((r) => r.id === thread.repoId)?.path
      : undefined
    const ensured = await ensureWakeWorktreeReady({
      project,
      thread,
      matchedRepoPath,
      worktreeService: this.opts.worktreeService,
      patchThread: (patch) =>
        this.patchThreadRecord(project.slug, thread.id, patch, true),
    })
    const active = ensured.thread
    const revokeThread = () =>
      this.opts.onRevokeThreadTokens?.(project.slug, active.id)

    if (ensured.recreated && isSleeping) {
      this.forgetSleepingTerminal(addr)
      if (currentTerm?.state === 'live') {
        await reclaimProjectTerminalZeroPty(this.herdrClient, addr, true)
      }
    } else if (isSleeping) {
      const layout = this.store.layoutFor(project.slug)
      const wakeCwd =
        active.worktreePath?.trim() ||
        active.cwd?.trim() ||
        currentTerm?.foreground?.cwd?.trim() ||
        currentTerm?.cwd?.trim() ||
        matchedRepoPath?.trim() ||
        layout.workspaceDir
      const managedTrustPolicy = resolveProjectThreadWakeTrustPolicy({
        worktreePath: active.worktreePath,
        matchedRepoPath,
        wakeCwd,
        projectDir: layout.projectDir,
        workspaceDir: layout.workspaceDir,
        projectsRoot: this.store.root.projectsRoot,
      })
      const projectLabels = buildProjectThreadLabels(project, active)
      const wakeRes = await this.wakeSleepingWithOverlay({
        wakeKey: `${project.slug}\0${active.id}`,
        addr,
        sourceTerminal: currentTerm,
        labels: projectLabels,
        managedTrustPolicy,
        target: {
          project,
          threadId: active.id,
          role: 'thread',
          engine: active.engine,
          machine: active.machine,
        },
        rollback: revokeThread,
        ensureLabels: (term) => {
          const sessionLabel =
            term.labels[VELA_SESSION_LABEL_KEY]?.trim() || active.sessionLabel
          const hasLabels =
            term.labels[PROJECT_LABEL_KEY]?.trim() === project.slug &&
            term.labels[PROJECT_THREAD_LABEL_KEY]?.trim() === active.id &&
            term.labels[PROJECT_ID_LABEL_KEY]?.trim() === project.id
          return hasLabels
            ? Promise.resolve(term)
            : this.herdrClient
                .label(
                  term.address,
                  buildProjectThreadLabels(project, active, sessionLabel),
                )
                .catch(() => term)
        },
      })
      if (!wakeRes.woken) return { woken: false, reason: wakeRes.reason }
      const label =
        wakeRes.terminal.labels[VELA_SESSION_LABEL_KEY]?.trim() ||
        active.sessionLabel
      return this.completeThreadWake(
        project,
        active.id,
        wakeRes.terminal,
        'sleep_service',
        label,
      )
    }

    if (!ensured.recreated && currentTerm?.state === 'live') {
      return this.alreadyLive(active, currentTerm)
    }

    const fromTerminal = currentTerm
      ? (
          await resolveProjectTerminalIdentity(currentTerm, {
            resolveActiveBinding: this.opts.resolveActiveBinding ?? undefined,
            resolveSessionIdentity: this.resolveSessionIdentity ?? undefined,
          })
        ).identity
      : null
    const identity =
      fromTerminal ?? parseSessionLabelIdentity(active.sessionLabel)
    if (!identity) return { woken: false, reason: 'no_session' }

    const layout = this.store.layoutFor(project.slug)
    const { sessionLabel, spawned } = await runWithRollback({
      rollback: revokeThread,
      action: async () => {
        const { env, bundle } = await this.prepareWakeEnv({
          project,
          threadId: active.id,
          role: 'thread',
          engine: identity.engine,
          machine: active.machine,
        })
        const spec = buildZeroPtyWakeLaunchSpec({
          project,
          thread: active,
          identity,
          currentTerm,
          matchedRepoPath,
          projectDir: layout.projectDir,
          workspaceDir: layout.workspaceDir,
          projectsRoot: this.store.root.projectsRoot,
          env,
          sessionBundle: bundle,
          defaultBypassPermissions: this.opts.getDefaultBypassPermissions?.(),
        })
        const trust = spec.managedTrustPolicy
          ? { managedTrustPolicy: spec.managedTrustPolicy }
          : undefined
        const launched = await launchViaLifecycleOrFallback({
          lifecycle: this.lifecycle,
          useLifecycle: !this.opts.launchOptions,
          runInput: spec.runInput,
          managedTrustPolicy: trust,
          fallback: () =>
            launchHerdrTerminal(this.herdrClient, spec.runInput, {
              ...this.opts.launchOptions,
              worktreeService: this.opts.worktreeService,
              ...trust,
            }),
        })
        return { sessionLabel: spec.sessionLabel, spawned: launched }
      },
    })
    return this.completeThreadWake(
      project,
      active.id,
      spawned,
      'zero_pty_resume',
      sessionLabel,
      currentTerm && currentTerm.address !== spawned.address
        ? async () => {
            await this.herdrClient.rm?.(currentTerm.address).catch(() => {})
          }
        : undefined,
    )
  }

  ensureMainAwake(slug: string): Promise<string | null> {
    const run = () => this.performEnsureMainAwake(slug)
    return this.mainWakes.run(slug, () =>
      this.opts.serializeMainWake ? this.opts.serializeMainWake(run) : run(),
    )
  }

  private async performEnsureMainAwake(slug: string): Promise<string | null> {
    const project = await this.store.getProject(slug)
    if (!project?.mainTerminalAddress) return null
    const addr = project.mainTerminalAddress
    if (!this.backend?.isSleeping(addr)) return addr

    const snapshot = this.herdrClient.getSnapshot()
    const existing = await resolveTerminalSnapshotOrGet(
      this.herdrClient,
      addr,
      { snapshot },
    )
    const mainThreadId =
      existing?.labels[PROJECT_THREAD_LABEL_KEY]?.trim() || 'main'
    const engine = resolveSleepingProjectEngine(
      snapshot,
      addr,
      existing,
      project.engineDefaults.coordinator.engine,
    )
    const mainLabels = {
      [PROJECT_LABEL_KEY]: project.slug,
      [PROJECT_ROLE_LABEL_KEY]: 'main',
      [PROJECT_THREAD_LABEL_KEY]: mainThreadId,
      [PROJECT_ID_LABEL_KEY]: project.id,
    }
    const wakeRes = await this.wakeSleepingWithOverlay({
      wakeKey: `${project.slug}\0main`,
      addr,
      sourceTerminal: existing,
      labels: mainLabels,
      managedTrustPolicy: {
        kind: 'vela_owned_project_dir',
        projectsRoot: this.store.root.projectsRoot,
      },
      target: { project, threadId: mainThreadId, role: 'main', engine },
      rollback: () => this.opts.onRevokeMainTokens?.(project.slug),
      ensureLabels: (term) => {
        const needsLabel =
          term.address !== addr &&
          (term.labels[PROJECT_LABEL_KEY]?.trim() !== project.slug ||
            term.labels[PROJECT_THREAD_LABEL_KEY]?.trim() !== mainThreadId)
        return needsLabel
          ? this.herdrClient.label(term.address, mainLabels).catch(() => term)
          : Promise.resolve(term)
      },
    })
    if (!wakeRes.woken) return null
    const nextAddr = wakeRes.terminal.address
    if (nextAddr !== addr) {
      await this.store.updateProject(project.slug, {
        mainTerminalAddress: nextAddr,
      })
    }
    this.touchActivity(nextAddr)
    return nextAddr
  }
}
