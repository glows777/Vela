/**
 * Project Auto-Sleep policy predicates & instant `O(1)` wake lease hooks,
 * backed by the shared `terminal-lifecycle` sleep/wake runner.
 */

import { join } from 'node:path'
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
  asProjectEngine,
  buildProjectThreadLabels,
  buildZeroPtyWakeLaunchSpec,
  detectProjectEngineFromTerminal,
  ensureWakeWorktreeReady,
  type ProjectSessionBindingLookup,
  type ProjectSessionIdentityResolver,
  parseSessionLabelIdentity,
  reclaimProjectTerminalZeroPty,
  requireProjectThread,
  resolveAndWriteThroughIdentity,
  resolveProjectTerminalIdentity,
  resolveProjectThreadWakeTrustPolicy,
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

async function reclaimForSleep(
  client: ProjectHerdrClient,
  address: string,
  terminal: HerdrTerminal | null,
  isRemote: boolean,
): Promise<string | null> {
  if (!terminal) return null
  if (terminal.state !== 'live') {
    return await reclaimProjectTerminalZeroPty(client, address, false)
  }
  let latest: HerdrTerminal | null = terminal
  if (isRemote && client.keys) {
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
    for (const [k, d] of [
      ['esc', 150],
      ['ctrl+c', 150],
      ['ctrl+c', 0],
    ] as const) {
      await client.keys(address, [k]).catch(() => {})
      if (d) await wait(d)
    }
    latest = null
    for (let waited = 0; waited < 1_500; waited += 100) {
      await wait(100)
      const cur = await client.get(address).catch(() => null)
      if (cur !== null) {
        latest = cur
        if (cur.state !== 'live') break
      }
    }
    latest ??= await client.get(address).catch(() => null)
  }
  return await reclaimProjectTerminalZeroPty(
    client,
    address,
    latest === null || latest.state === 'live',
  )
}

export class ProjectSleepPolicy {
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

  constructor(private readonly opts: ProjectSleepPolicyOptions) {
    this.lifecycle = opts.terminalLifecycle ?? null
    this.backend = normalizeSleepBackend(
      opts.terminalLifecycle,
      opts.sleepService,
    )
    this.resolveSessionIdentity = opts.resolveSessionIdentity ?? null
    this.now = opts.now ?? Date.now
    this.pendingWakeOverlays = new PendingWakeOverlayTracker(this.now)
  }

  setSessionIdentityResolver(r: ProjectSessionIdentityResolver | null) {
    this.resolveSessionIdentity = r
  }
  start = () =>
    this.sweeper.start(
      Math.max(0, this.opts.sweepIntervalMs ?? DEFAULT_SWEEP_INTERVAL_MS),
      () => this.sweepIdleThreads(),
    )
  dispose(): void {
    this.sweeper.dispose()
    this.activity.clear()
    this.mainWakes.clear()
    this.threadWakes.clear()
    this.pendingWakeOverlays.clear()
  }
  isTerminalSleeping = (addr: string) =>
    this.lifecycle?.getPhase(addr) === 'sleeping' ||
    Boolean(
      this.backend?.isSleeping(addr) ||
        this.opts.herdrClient.getSnapshot().sleeping?.[addr],
    )
  forgetSleepingTerminal = (addr: string) =>
    this.backend?.forgetTerminal?.(addr)
  async sleepTerminalIfPossible(addr: string): Promise<boolean> {
    if (!this.backend || this.isTerminalSleeping(addr)) return false
    return Boolean(
      (
        await this.backend
          .sleepTerminal(addr, { manual: true })
          .catch(() => null)
      )?.slept,
    )
  }
  touchActivity(addr: string, atMs = this.now()): void {
    if (this.sweeper.isDisposed()) return
    this.activity.touch(addr, atMs)
    this.backend?.touchActivity?.(addr)
  }
  observeSnapshot(snapshot: HerdrSnapshot): void {
    if (this.sweeper.isDisposed() || snapshot.connection !== 'connected') return
    this.pendingWakeOverlays.observeSnapshot(snapshot)
    if (!this.lifecycle) {
      this.activity.observeSnapshot(snapshot, this.now(), {
        filter: (t) => Boolean(t.labels[PROJECT_LABEL_KEY]?.trim()),
        includeOngoingAsActive: true,
      })
    }
  }
  augmentReconcileSnapshot = (s: HerdrSnapshot) =>
    this.pendingWakeOverlays.augmentSnapshot(s)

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
      agentDir: this.opts.store.root.agentDir,
      mcpSessionProvider: this.opts.mcpSessionProvider ?? null,
      machineExec: this.opts.herdrClient.machineExec?.bind(
        this.opts.herdrClient,
      ),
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
      const res = await wakeSleepingTerminalWithEnv({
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
      if (!res.woken) this.pendingWakeOverlays.abort(params.wakeKey)
      return res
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
    const updated = await this.opts.store.mutateThreads(slug, (existing) => {
      const idx = existing.findIndex((i) => i.id === threadId)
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
    const { store, herdrClient: hc } = this.opts
    const { project, thread } = await requireProjectThread(
      store,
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
    const snapshot = hc.getSnapshot()
    const terminal = await resolveTerminalSnapshotOrGet(hc, addr, { snapshot })
    const isRemote = Boolean(terminal && terminal.machine !== null)
    if (isRemote && !(options?.reclaimZeroPty && thread.status === 'done'))
      return skip('remote')
    const preErr = await evaluateSleepPreconditions({
      address: addr,
      terminal,
      snapshot,
      manual: options?.manual,
      isViewed: this.opts.isTerminalViewed,
      checkOngoingBeforeSleep: this.opts.checkOngoingBeforeSleep,
      checkActiveSubagentsBeforeSleep:
        this.opts.checkActiveSubagentsBeforeSleep,
    })
    if (preErr) return skip(preErr)

    const id = terminal
      ? await resolveAndWriteThroughIdentity(terminal, {
          resolveActiveBinding: this.opts.resolveActiveBinding ?? undefined,
          resolveSessionIdentity: this.resolveSessionIdentity ?? undefined,
          labelTerminal: (t, l) => hc.label(t, l),
          persistedSessionLabels: this.opts.persistedSessionLabels,
        })
      : parseSessionLabelIdentity(thread.sessionLabel)
    const sessionLabel = id?.sessionLabel ?? thread.sessionLabel?.trim()
    if (!sessionLabel) return skip('no_session')
    await this.patchThreadRecord(project.slug, thread.id, { sessionLabel })

    const outcome = await executeBackendOrZeroPtySleep({
      address: addr,
      terminal,
      isRemote,
      backend: this.backend,
      manualBackendSleep: options?.manual === true || thread.status === 'done',
      reclaimZeroPty: options?.reclaimZeroPty === true,
      reclaimTerminal: () => reclaimForSleep(hc, addr, terminal!, isRemote),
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
      const snapshot = this.opts.herdrClient.getSnapshot()
      if (snapshot.connection !== 'connected') return empty
      const nowMs = this.now()
      const byAddr = new Map(snapshot.terminals.map((t) => [t.address, t]))
      const idleMs = Math.max(0, this.opts.doneIdleMs ?? DEFAULT_DONE_IDLE_MS)
      const items: Array<{ projectSlug: string; thread: ProjectThreadRef }> = []
      for (const p of await this.opts.store.listProjects({
        includeArchived: false,
      })) {
        if (!p.autoSleepIdleThreads) continue
        for (const thread of await this.opts.store.listThreads(p.slug)) {
          if (thread.status !== 'done') continue
          const addr = thread.terminalAddress
          const term = byAddr.get(addr)
          const rec = this.lifecycle?.getTerminal(addr) ?? null
          const active = rec
            ? rec.phase !== 'idle' ||
              rec.effectiveStatusState === 'error' ||
              rec.ongoing?.blocksAutoSleep === true ||
              (rec.activeSubagents?.count ?? 0) > 0
            : term?.status?.state === 'working' ||
              term?.status?.state === 'blocked' ||
              term?.status?.state === 'error' ||
              snapshot.ongoing?.[addr]?.blocksAutoSleep === true ||
              (snapshot.activeSubagents?.[addr]?.count ?? 0) > 0
          if (
            this.isTerminalSleeping(addr) ||
            term?.state !== 'live' ||
            active
          ) {
            continue
          }
          const last = Math.max(
            this.activity.get(addr),
            rec?.lastActiveAtMs ?? 0,
            term.status_ms ?? 0,
            term.created_ms ?? 0,
            thread.updatedAt,
          )
          if (nowMs - last >= idleMs)
            items.push({ projectSlug: p.slug, thread })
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
    const { store, herdrClient: hc, worktreeService } = this.opts
    const { project, thread } = await requireProjectThread(
      store,
      slug,
      threadId,
    )
    const addr = thread.terminalAddress
    const cur = await resolveTerminalSnapshotOrGet(hc, addr, {
      snapshot: hc.getSnapshot(),
    })
    const isSleeping = Boolean(this.backend && this.isTerminalSleeping(addr))
    if (
      !isSleeping &&
      cur?.state === 'live' &&
      thread.worktreeCleanedAt === undefined
    ) {
      return this.alreadyLive(thread, cur)
    }

    const matchedRepoPath = thread.repoId
      ? project.repos.find((r) => r.id === thread.repoId)?.path
      : undefined
    const ensured = await ensureWakeWorktreeReady({
      project,
      thread,
      matchedRepoPath,
      worktreeService,
      patchThread: (p) =>
        this.patchThreadRecord(project.slug, thread.id, p, true),
    })
    const active = ensured.thread
    const revokeThread = () =>
      this.opts.onRevokeThreadTokens?.(project.slug, active.id)
    const layout = store.layoutFor(project.slug)
    const wakeCwd =
      active.worktreePath?.trim() ||
      active.cwd?.trim() ||
      cur?.foreground?.cwd?.trim() ||
      cur?.cwd?.trim() ||
      matchedRepoPath?.trim() ||
      layout.workspaceDir ||
      join(layout.projectDir, 'workspace')
    const managedTrustPolicy = resolveProjectThreadWakeTrustPolicy({
      worktreePath: active.worktreePath,
      matchedRepoPath,
      wakeCwd,
      projectDir: layout.projectDir,
      workspaceDir: layout.workspaceDir,
      projectsRoot: store.root.projectsRoot,
    })

    if (ensured.recreated && isSleeping) {
      this.forgetSleepingTerminal(addr)
      if (cur?.state === 'live')
        await reclaimProjectTerminalZeroPty(hc, addr, true)
    } else if (isSleeping) {
      const wakeRes = await this.wakeSleepingWithOverlay({
        wakeKey: `${project.slug}\0${active.id}`,
        addr,
        sourceTerminal: cur,
        labels: buildProjectThreadLabels(project, active),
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
          const sl =
            term.labels[VELA_SESSION_LABEL_KEY]?.trim() || active.sessionLabel
          return term.labels[PROJECT_LABEL_KEY]?.trim() === project.slug &&
            term.labels[PROJECT_THREAD_LABEL_KEY]?.trim() === active.id &&
            term.labels[PROJECT_ID_LABEL_KEY]?.trim() === project.id
            ? Promise.resolve(term)
            : hc
                .label(
                  term.address,
                  buildProjectThreadLabels(project, active, sl),
                )
                .catch(() => term)
        },
      })
      if (!wakeRes.woken) return { woken: false, reason: wakeRes.reason }
      return this.completeThreadWake(
        project,
        active.id,
        wakeRes.terminal,
        'sleep_service',
        wakeRes.terminal.labels[VELA_SESSION_LABEL_KEY]?.trim() ||
          active.sessionLabel,
      )
    }

    if (!ensured.recreated && cur?.state === 'live')
      return this.alreadyLive(active, cur)
    const fromTerminal = cur
      ? (
          await resolveProjectTerminalIdentity(cur, {
            resolveActiveBinding: this.opts.resolveActiveBinding ?? undefined,
            resolveSessionIdentity: this.resolveSessionIdentity ?? undefined,
          })
        ).identity
      : null
    const identity =
      fromTerminal ?? parseSessionLabelIdentity(active.sessionLabel)
    if (!identity) return { woken: false, reason: 'no_session' }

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
          currentTerm: cur,
          matchedRepoPath,
          projectDir: layout.projectDir,
          workspaceDir: layout.workspaceDir,
          projectsRoot: store.root.projectsRoot,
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
            launchHerdrTerminal(hc, spec.runInput, {
              ...this.opts.launchOptions,
              worktreeService,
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
      cur && cur.address !== spawned.address
        ? async () => {
            await hc.rm?.(cur.address).catch(() => {})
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
    const { store, herdrClient: hc } = this.opts
    const project = await store.getProject(slug)
    const addr = project?.mainTerminalAddress
    if (!project || !addr || !this.backend?.isSleeping(addr))
      return addr ?? null
    const snapshot = hc.getSnapshot()
    const existing = await resolveTerminalSnapshotOrGet(hc, addr, { snapshot })
    const mainThreadId =
      existing?.labels[PROJECT_THREAD_LABEL_KEY]?.trim() || 'main'
    const engine =
      asProjectEngine(snapshot.sleeping?.[addr]?.agent) ??
      (existing ? detectProjectEngineFromTerminal(existing) : null) ??
      project.engineDefaults.coordinator.engine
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
        projectsRoot: store.root.projectsRoot,
      },
      target: { project, threadId: mainThreadId, role: 'main', engine },
      rollback: () => this.opts.onRevokeMainTokens?.(project.slug),
      ensureLabels: (t) =>
        t.address !== addr &&
        (t.labels[PROJECT_LABEL_KEY]?.trim() !== project.slug ||
          t.labels[PROJECT_THREAD_LABEL_KEY]?.trim() !== mainThreadId)
          ? hc.label(t.address, mainLabels).catch(() => t)
          : Promise.resolve(t),
    })
    if (!wakeRes.woken) return null
    const nextAddr = wakeRes.terminal.address
    if (nextAddr !== addr)
      await store.updateProject(project.slug, { mainTerminalAddress: nextAddr })
    this.touchActivity(nextAddr)
    return nextAddr
  }
}
