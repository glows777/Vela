/** Auto-Sleep 0-PTY reclamation & instant `O(1)` wake policy for Vela Projects. */

import type {
  HerdrSleepTerminalResult,
  HerdrSnapshot,
  HerdrTerminal,
  HerdrWakeTerminalResult,
} from '../../shared/herdr.ts'
import type { ResumableEngineId } from '../../shared/herdr-resume.ts'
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
import { checkAutoSleepGuardReason } from '../herdr/sleep-helpers.ts'
import type { GitWorktreeService } from '../herdr/worktree-service.ts'
import type {
  ProjectHerdrClient,
  ProjectMcpSessionProvider,
  ProjectRemoteApiProvider,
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
  resolveSleepingProjectEngine,
  type ThreadWakePatch,
} from './thread-status.ts'

const VELA_SESSION_LABEL_KEY = 'vela.session'
const DEFAULT_DONE_IDLE_MS = 5 * 60_000
const DEFAULT_SWEEP_INTERVAL_MS = 60_000
const DEFAULT_MAX_SLEEP_PER_SWEEP = 4

/** Structural adapter interface satisfied directly by `HerdrSleepService`. */
export type ProjectSleepServiceAdapter = {
  isSleeping(address: string): boolean
  sleepTerminal(
    address: string,
    options?: { manual?: boolean },
  ): Promise<HerdrSleepTerminalResult>
  wakeTerminal(
    address: string,
    options?: {
      env?: Record<string, string>
      transformResumeArgv?: (
        argv: readonly string[],
        agent: ResumableEngineId,
      ) => string[]
    },
  ): Promise<HerdrWakeTerminalResult>
  ensureAwakeForSend?(address: string): Promise<string>
  touchActivity?(address: string): void
  forgetTerminal?(address: string): void
}

type SleepThreadBase = {
  projectSlug: string
  threadId: string
  terminalAddress: string
}

export type ProjectSleepThreadResult = SleepThreadBase &
  (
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
  sleepService?: ProjectSleepServiceAdapter | null
  launchOptions?: Omit<HerdrLaunchOptions, 'worktreeService'>
  getDefaultBypassPermissions?: () => boolean
  getDefaultInjectHostContext?: () => boolean
  remoteApiProvider?: ProjectRemoteApiProvider | null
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

/**
 * Policy coordinator connecting `ProjectRuntime` idle/`Done` threads onto
 * `HerdrSleepService` + H2 `session-identity.ts` for safe 0-PTY reclamation
 * and instant `O(1)` wake on click or message.
 */
export class ProjectSleepPolicy {
  private readonly opts: ProjectSleepPolicyOptions
  private readonly store: ProjectStore
  private readonly herdrClient: ProjectHerdrClient
  private readonly sleepService: ProjectSleepServiceAdapter | null
  private remoteApiProvider: ProjectRemoteApiProvider | null
  private mcpSessionProvider: ProjectMcpSessionProvider | null
  private resolveSessionIdentity: ProjectSessionIdentityResolver | null
  private readonly now: () => number

  private readonly lastActiveMs = new Map<string, number>()
  private readonly wakingMainBySlug = new Map<string, Promise<string | null>>()
  private readonly wakingThreadByKey = new Map<
    string,
    Promise<ProjectWakeThreadResult>
  >()
  private sweepTimer: ReturnType<typeof setInterval> | null = null
  private sweeping = false
  private disposed = false

  constructor(options: ProjectSleepPolicyOptions) {
    this.opts = options
    this.store = options.store
    this.herdrClient = options.herdrClient
    this.sleepService = options.sleepService ?? null
    this.remoteApiProvider = options.remoteApiProvider ?? null
    this.mcpSessionProvider = options.mcpSessionProvider ?? null
    this.resolveSessionIdentity = options.resolveSessionIdentity ?? null
    this.now = options.now ?? Date.now
  }

  setRemoteApiProvider(provider: ProjectRemoteApiProvider | null): void {
    this.remoteApiProvider = provider
  }

  setSessionIdentityResolver(
    resolver: ProjectSessionIdentityResolver | null,
  ): void {
    this.resolveSessionIdentity = resolver
  }

  start(): void {
    const intervalMs = Math.max(
      0,
      this.opts.sweepIntervalMs ?? DEFAULT_SWEEP_INTERVAL_MS,
    )
    if (this.disposed || this.sweepTimer || intervalMs === 0) return
    this.sweepTimer = setInterval(() => {
      if (!this.disposed) void this.sweepIdleThreads().catch(() => {})
    }, intervalMs)
    this.sweepTimer.unref?.()
  }

  dispose(): void {
    this.disposed = true
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer)
      this.sweepTimer = null
    }
    this.lastActiveMs.clear()
    this.wakingMainBySlug.clear()
    this.wakingThreadByKey.clear()
  }

  isTerminalSleeping(address: string): boolean {
    return Boolean(
      this.sleepService?.isSleeping(address) ||
        this.herdrClient.getSnapshot().sleeping?.[address],
    )
  }

  forgetSleepingTerminal(address: string): void {
    this.sleepService?.forgetTerminal?.(address)
  }

  private buildWakeEnv(input: {
    project: ProjectRecord
    threadId: string
    role: 'main' | 'thread'
    engine?: ProjectThreadRef['engine']
    machine?: string | null
    onBundleReady?: Parameters<typeof buildProjectWakeEnv>[0]['onBundleReady']
  }): Promise<Record<string, string>> {
    return buildProjectWakeEnv({
      ...input,
      agentDir: this.store.root.agentDir,
      projectsSockFile: this.store.root.projectsSockFile,
      mcpSessionProvider: this.mcpSessionProvider,
      machineExec: this.herdrClient.machineExec?.bind(this.herdrClient),
      injectHostContext: this.opts.getDefaultInjectHostContext?.(),
      home: this.opts.launchOptions?.home,
      env: this.opts.launchOptions?.env,
      remoteApiProvider: this.remoteApiProvider,
      now: this.now,
    })
  }

  touchActivity(address: string, atMs = this.now()): void {
    if (this.disposed) return
    this.lastActiveMs.set(address, atMs)
    this.sleepService?.touchActivity?.(address)
  }

  observeSnapshot(snapshot: HerdrSnapshot): void {
    if (this.disposed || snapshot.connection !== 'connected') return
    const nowMs = this.now()
    for (const term of snapshot.terminals) {
      if (!term.labels[PROJECT_LABEL_KEY]?.trim()) continue
      const observed = Math.max(term.status_ms ?? 0, term.created_ms ?? 0)
      const prev = this.lastActiveMs.get(term.address) ?? 0
      if (isTerminalActiveForProjectSleep(snapshot, term)) {
        this.lastActiveMs.set(term.address, Math.max(prev, nowMs))
      } else if (observed > prev) {
        this.lastActiveMs.set(term.address, observed)
      }
    }
  }

  private async resolveTerminal(
    addr: string,
    snapshot = this.herdrClient.getSnapshot(),
  ): Promise<HerdrTerminal | null> {
    return (
      snapshot.terminals.find((t) => t.address === addr) ??
      (await this.herdrClient.get(addr).catch(() => null))
    )
  }

  private emitSlept(
    result: Extract<ProjectSleepThreadResult, { slept: true }>,
  ): Extract<ProjectSleepThreadResult, { slept: true }> {
    this.opts.onRevokeThreadTokens?.(result.projectSlug, result.threadId)
    this.opts.onEvent?.({ type: 'thread_slept', result })
    return result
  }

  private emitWoken(
    projectSlug: string,
    result: Extract<ProjectWakeThreadResult, { woken: true }>,
  ): Extract<ProjectWakeThreadResult, { woken: true }> {
    this.opts.onEvent?.({ type: 'thread_woken', projectSlug, result })
    return result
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
      const cur = existing[idx]!
      const nextThread = applyThreadWakePatch(cur, patch, this.now())
      if (!nextThread) return { result: cur }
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

  /**
   * Ensures H2 `vela.session` identity is persisted on `hc` and `threads.json`, then
   * reclaims the thread's PTY via `HerdrSleepService` (or 0-PTY cleanup if already exited).
   */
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
    const terminal = await this.resolveTerminal(addr, snapshot)
    const isRemote = Boolean(terminal && terminal.machine !== null)
    if (isRemote && !(options?.reclaimZeroPty && thread.status === 'done')) {
      return skip('remote')
    }

    if (
      terminal?.state === 'live' &&
      (terminal.status?.state === 'working' ||
        terminal.status?.state === 'blocked' ||
        terminal.status?.state === 'error')
    ) {
      return skip('busy')
    }

    if (!options?.manual) {
      if (this.opts.isTerminalViewed?.(addr)) return skip('viewed')
      const guardReason = await checkAutoSleepGuardReason({
        address: addr,
        snapshot,
        checkOngoingBeforeSleep: this.opts.checkOngoingBeforeSleep,
        checkActiveSubagentsBeforeSleep:
          this.opts.checkActiveSubagentsBeforeSleep,
      })
      if (guardReason) return skip(guardReason)
    }
    if (snapshot.queues?.[addr]?.items.length) return skip('queued_messages')

    // Guarantee H2 canonical session identity + unconditional `vela.session` write-through
    // BEFORE releasing the PTY so O(1) recovery is airtight across exit and host restart.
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

    if (terminal?.state === 'live' && !isRemote && this.sleepService) {
      const res = await this.sleepService.sleepTerminal(addr, {
        manual: options?.manual === true || thread.status === 'done',
      })
      if (!res.slept) return skip(res.reason)
      return this.emitSlept({
        slept: true,
        projectSlug: project.slug,
        threadId,
        terminalAddress: addr,
        sessionLabel,
        mode: 'sleep_service',
      })
    }
    if (terminal?.state === 'live' && !options?.reclaimZeroPty) {
      return skip('sleep_service_unavailable')
    }
    if (terminal && options?.reclaimZeroPty) {
      const reclaimErr = await reclaimProjectTerminalForSleep(
        this.herdrClient,
        addr,
        terminal,
        isRemote,
      )
      if (reclaimErr) return skip(reclaimErr)
    }

    return this.emitSlept({
      slept: true,
      projectSlug: project.slug,
      threadId,
      terminalAddress: addr,
      sessionLabel,
      mode: 'zero_pty',
    })
  }

  /** Sweeps idle `Done` worker threads across all projects with `autoSleepIdleThreads: true`. */
  async sweepIdleThreads(): Promise<ProjectSleepSweepResult> {
    if (this.disposed || this.sweeping) {
      return { slept: [], skipped: [] }
    }
    const snapshot = this.herdrClient.getSnapshot()
    if (snapshot.connection !== 'connected') {
      return { slept: [], skipped: [] }
    }

    this.sweeping = true
    try {
      const nowMs = this.now()
      const projects = await this.store.listProjects({ includeArchived: false })
      const terminalByAddr = new Map(
        snapshot.terminals.map((t) => [t.address, t]),
      )
      const slept: ProjectSleepThreadResult[] = []
      const skipped: ProjectSleepSweepResult['skipped'] = []

      const maxSleep = Math.max(
        1,
        this.opts.maxSleepPerSweep ?? DEFAULT_MAX_SLEEP_PER_SWEEP,
      )
      const doneIdleMs = Math.max(
        0,
        this.opts.doneIdleMs ?? DEFAULT_DONE_IDLE_MS,
      )

      for (const project of projects) {
        if (this.disposed || slept.length >= maxSleep) break
        if (!project.autoSleepIdleThreads) continue

        const threads = await this.store.listThreads(project.slug)
        for (const thread of threads) {
          if (this.disposed || slept.length >= maxSleep) break
          if (thread.status !== 'done') continue
          const addr = thread.terminalAddress
          if (
            this.sleepService?.isSleeping(addr) ||
            snapshot.sleeping?.[addr]
          ) {
            continue
          }
          const term = terminalByAddr.get(addr)
          if (term?.state !== 'live') continue
          if (isTerminalActiveForProjectSleep(snapshot, term)) continue

          const lastActive = Math.max(
            this.lastActiveMs.get(addr) ?? 0,
            term.status_ms ?? 0,
            term.created_ms ?? 0,
            thread.updatedAt,
          )
          if (nowMs - lastActive < doneIdleMs) continue

          const outcome = await this.sleepThread(project.slug, thread.id, {
            reclaimZeroPty: thread.machine !== null,
          })
          if (outcome.slept) {
            slept.push(outcome)
          } else {
            skipped.push({
              projectSlug: project.slug,
              threadId: thread.id,
              reason: outcome.reason,
            })
          }
        }
      }

      return { slept, skipped }
    } finally {
      this.sweeping = false
    }
  }

  private coalesceWake<T>(
    map: Map<string, Promise<T>>,
    key: string,
    run: () => Promise<T>,
  ): Promise<T> {
    const existing = map.get(key)
    if (existing) return existing
    const task = run().finally(() => {
      if (map.get(key) === task) map.delete(key)
    })
    map.set(key, task)
    return task
  }

  private async wakeViaSleepService(
    addr: string,
    envInput: {
      project: ProjectRecord
      threadId: string
      role: 'main' | 'thread'
      engine?: ProjectThreadRef['engine']
      machine?: string | null
    },
    revokeTokens: () => void,
  ): Promise<HerdrWakeTerminalResult> {
    revokeTokens()
    let sessionBundle: MaterializedProjectSessionBundle | null = null
    const env = await this.buildWakeEnv({
      ...envInput,
      onBundleReady: (bundle) => {
        sessionBundle = bundle
      },
    })
    const transformResumeArgv = sessionBundle
      ? (argv: readonly string[], agent: ResumableEngineId) =>
          attachProjectSessionBundleToArgv(argv, agent, sessionBundle)
      : undefined
    try {
      const wakeRes = await this.sleepService!.wakeTerminal(addr, {
        env,
        ...(transformResumeArgv ? { transformResumeArgv } : {}),
      })
      if (!wakeRes.woken) revokeTokens()
      return wakeRes
    } catch (error) {
      revokeTokens()
      throw error
    }
  }

  /**
   * Instant `O(1)` wake for a slept, exited (`--keep`), or 0-PTY reclaimed thread,
   * restoring project labels (`vela.project`, `vela.role`, `vela.thread`, `vela.session`)
   * and atomically updating `threads.json` when relaunched on a new terminal address.
   */
  wakeThread(slug: string, threadId: string): Promise<ProjectWakeThreadResult> {
    return this.coalesceWake(
      this.wakingThreadByKey,
      `${slug}\0${threadId}`,
      () => this.performWakeThread(slug, threadId),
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
    const snapshot = this.herdrClient.getSnapshot()
    const currentTerm = await this.resolveTerminal(addr, snapshot)
    const isSleeping = Boolean(
      this.sleepService &&
        (this.sleepService.isSleeping(addr) || snapshot.sleeping?.[addr]),
    )

    // Fast path: already live, not sleeping, and worktree not marked cleaned.
    if (
      !isSleeping &&
      currentTerm?.state === 'live' &&
      thread.worktreeCleanedAt === undefined
    ) {
      this.touchActivity(currentTerm.address)
      return {
        woken: true,
        mode: 'already_live',
        thread,
        terminal: currentTerm,
      }
    }

    // Re-materialize cleaned or missing managed worktrees BEFORE sleep-service
    // wake or minting scoped Bearer tokens so ENOENT / setup failure never leaks tokens.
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
    const activeThread = ensured.thread

    // If the worktree had to be recreated while a stale sleep record existed
    // (e.g. external deletion or post-cleanup wake within sleep prune window),
    // drop the stale sleep record and fall through to zero-PTY resume so the new
    // directory inode gets fresh trust + updated branch labels.
    if (ensured.recreated && isSleeping) {
      this.sleepService?.forgetTerminal?.(addr)
      if (currentTerm?.state === 'live') {
        await reclaimProjectTerminalZeroPty(this.herdrClient, addr, true)
      }
    } else if (isSleeping) {
      // 1. Live `HerdrSleepService` sleep record -> wake with freshly minted project env/token.
      const wakeRes = await this.wakeViaSleepService(
        addr,
        {
          project,
          threadId: activeThread.id,
          role: 'thread',
          engine: activeThread.engine,
          machine: activeThread.machine,
        },
        () => this.opts.onRevokeThreadTokens?.(project.slug, activeThread.id),
      )
      if (!wakeRes.woken) return { woken: false, reason: wakeRes.reason }
      const sessionLabel =
        wakeRes.terminal.labels[VELA_SESSION_LABEL_KEY]?.trim() ||
        activeThread.sessionLabel
      const relabeled = await this.herdrClient
        .label(
          wakeRes.terminal.address,
          buildProjectThreadLabels(project, activeThread, sessionLabel),
        )
        .catch(() => wakeRes.terminal)
      const updatedThread = (await this.patchThreadRecord(
        project.slug,
        activeThread.id,
        { terminalAddress: relabeled.address, sessionLabel },
        true,
      ))!
      this.touchActivity(relabeled.address)
      return this.emitWoken(project.slug, {
        woken: true,
        mode: 'sleep_service',
        thread: updatedThread,
        terminal: relabeled,
      })
    }

    // 2. Already live and not sleeping (e.g. live terminal whose worktree stayed intact).
    if (!ensured.recreated && currentTerm?.state === 'live') {
      this.touchActivity(currentTerm.address)
      return {
        woken: true,
        mode: 'already_live',
        thread: activeThread,
        terminal: currentTerm,
      }
    }

    // 3. 0-PTY / finished `--keep` / host-restart O(1) recovery via H2 `vela.session`.
    const fromTerminal = currentTerm
      ? (
          await resolveProjectTerminalIdentity(currentTerm, {
            resolveActiveBinding: this.opts.resolveActiveBinding ?? undefined,
            resolveSessionIdentity: this.resolveSessionIdentity ?? undefined,
          })
        ).identity
      : null
    const identity =
      fromTerminal ?? parseSessionLabelIdentity(activeThread.sessionLabel)
    if (!identity) return { woken: false, reason: 'no_session' }

    const layout = this.store.layoutFor(project.slug)
    this.opts.onRevokeThreadTokens?.(project.slug, activeThread.id)
    let sessionBundle: Parameters<
      typeof buildZeroPtyWakeLaunchSpec
    >[0]['sessionBundle']
    const env = await this.buildWakeEnv({
      project,
      threadId: activeThread.id,
      role: 'thread',
      engine: identity.engine,
      machine: activeThread.machine,
      onBundleReady: (bundle) => {
        sessionBundle = bundle
      },
    })
    const { sessionLabel, runInput, managedTrustPolicy } =
      buildZeroPtyWakeLaunchSpec({
        project,
        thread: activeThread,
        identity,
        currentTerm,
        matchedRepoPath,
        projectDir: layout.projectDir,
        workspaceDir: layout.workspaceDir,
        projectsRoot: this.store.root.projectsRoot,
        env,
        sessionBundle,
        defaultBypassPermissions: this.opts.getDefaultBypassPermissions?.(),
      })
    let spawned: HerdrTerminal
    try {
      spawned = await launchHerdrTerminal(this.herdrClient, runInput, {
        ...this.opts.launchOptions,
        worktreeService: this.opts.worktreeService,
        ...(managedTrustPolicy ? { managedTrustPolicy } : {}),
      })
    } catch (error) {
      this.opts.onRevokeThreadTokens?.(project.slug, activeThread.id)
      throw error
    }

    const updatedThread = (await this.patchThreadRecord(
      project.slug,
      activeThread.id,
      { terminalAddress: spawned.address, sessionLabel },
      true,
    ))!
    if (currentTerm && currentTerm.address !== spawned.address) {
      await this.herdrClient.rm?.(currentTerm.address).catch(() => {})
    }
    this.touchActivity(spawned.address)
    return this.emitWoken(project.slug, {
      woken: true,
      mode: 'zero_pty_resume',
      thread: updatedThread,
      terminal: spawned,
    })
  }

  /** Wakes a sleeping Main Coordinator with fresh project env/token before delivery. */
  ensureMainAwake(slug: string): Promise<string | null> {
    const run = () => this.performEnsureMainAwake(slug)
    return this.coalesceWake(this.wakingMainBySlug, slug, () =>
      this.opts.serializeMainWake ? this.opts.serializeMainWake(run) : run(),
    )
  }

  private async performEnsureMainAwake(slug: string): Promise<string | null> {
    const project = await this.store.getProject(slug)
    if (!project?.mainTerminalAddress) return null
    const addr = project.mainTerminalAddress
    if (!this.sleepService?.isSleeping(addr)) return addr

    const snapshot = this.herdrClient.getSnapshot()
    const existingTerm = await this.resolveTerminal(addr, snapshot)
    const mainThreadId =
      existingTerm?.labels[PROJECT_THREAD_LABEL_KEY]?.trim() || 'main'
    const mainEngine = resolveSleepingProjectEngine(
      snapshot,
      addr,
      existingTerm,
      project.engineDefaults.coordinator.engine,
    )

    const wakeRes = await this.wakeViaSleepService(
      addr,
      { project, threadId: mainThreadId, role: 'main', engine: mainEngine },
      () => this.opts.onRevokeMainTokens?.(project.slug),
    )
    if (!wakeRes.woken) return null
    const nextAddr = wakeRes.terminal.address
    if (nextAddr !== addr) {
      await this.herdrClient
        .label(nextAddr, {
          [PROJECT_LABEL_KEY]: project.slug,
          [PROJECT_ROLE_LABEL_KEY]: 'main',
          [PROJECT_THREAD_LABEL_KEY]: mainThreadId,
          [PROJECT_ID_LABEL_KEY]: project.id,
        })
        .catch(() => {})
      await this.store.updateProject(project.slug, {
        mainTerminalAddress: nextAddr,
      })
    }
    this.touchActivity(nextAddr)
    return nextAddr
  }
}
