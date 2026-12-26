/**
 * Auto-Sleep 0-PTY reclamation & instant `O(1)` wake policy for Vela Projects v2.
 *
 * - Tracks idle and `Done` project threads and invokes `HerdrSleepService` (via a
 *   clean adapter interface) when `project.autoSleepIdleThreads` is enabled.
 * - Guarantees H2 `vela.session` identity resolution and unconditional write-through
 *   (`main/herdr/session-identity.ts`) BEFORE reclaiming any PTY, and persists
 *   `sessionLabel` in `threads.json` so wake-on-click / wake-on-message recovers
 *   `O(1)` across both live `HerdrSleepService` sleep and 0-PTY host restarts.
 */

import {
  HERDR_PINNED_LABEL,
  HERDR_TITLE_LABEL,
  type HerdrRunInput,
  type HerdrSleepTerminalResult,
  type HerdrSnapshot,
  type HerdrTerminal,
  type HerdrWakeTerminalResult,
} from '../../shared/herdr.ts'
import { buildResumedEngineArgv } from '../../shared/herdr-ops.ts'
import {
  PROJECT_GIT_BRANCH_LABEL_KEY,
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
import type { GitWorktreeService } from '../herdr/worktree-service.ts'
import type {
  ProjectHerdrClient,
  ProjectRemoteApiProvider,
} from './launcher.ts'
import { buildProjectEnv } from './launcher-argv.ts'
import type { ProjectStore } from './store.ts'
import {
  type ProjectSessionBindingLookup,
  type ProjectSessionIdentityResolver,
  parseSessionLabelIdentity,
  resolveAndWriteThroughIdentity,
  resolveProjectTerminalIdentity,
} from './thread-status.ts'

const VELA_SESSION_LABEL_KEY = 'vela.session'
const DEFAULT_DONE_IDLE_MS = 5 * 60_000
const DEFAULT_READY_IDLE_MS = 15 * 60_000
const DEFAULT_SWEEP_INTERVAL_MS = 60_000
const DEFAULT_MAX_SLEEP_PER_SWEEP = 4

/** Structural adapter interface satisfied directly by `HerdrSleepService`. */
export type ProjectSleepServiceAdapter = {
  isSleeping(address: string): boolean
  sleepTerminal(
    address: string,
    options?: { manual?: boolean },
  ): Promise<HerdrSleepTerminalResult>
  wakeTerminal(address: string): Promise<HerdrWakeTerminalResult>
  ensureAwakeForSend?(address: string): Promise<string>
  touchActivity?(address: string): void
}

export type ProjectSleepThreadResult =
  | {
      slept: true
      projectSlug: string
      threadId: string
      terminalAddress: string
      sessionLabel: string
      mode: 'sleep_service' | 'zero_pty'
    }
  | {
      slept: false
      projectSlug: string
      threadId: string
      terminalAddress: string
      reason: string
    }

export type ProjectWakeThreadResult =
  | {
      woken: true
      mode: 'already_live' | 'sleep_service' | 'zero_pty_resume'
      thread: ProjectThreadRef
      terminal: HerdrTerminal
    }
  | {
      woken: false
      reason: string
    }

export type ProjectSleepSweepResult = {
  slept: ProjectSleepThreadResult[]
  skipped: Array<{
    projectSlug: string
    threadId: string
    reason: string
  }>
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
  remoteApiProvider?: ProjectRemoteApiProvider | null
  resolveActiveBinding?: ProjectSessionBindingLookup | null
  resolveSessionIdentity?: ProjectSessionIdentityResolver | null
  persistedSessionLabels?: Set<string>
  isTerminalViewed?: (address: string) => boolean
  doneIdleMs?: number
  idleThreadMs?: number
  sweepIntervalMs?: number
  maxSleepPerSweep?: number
  now?: () => number
  onEvent?: (event: ProjectSleepPolicyEvent) => void
}

function isTerminalNotFoundError(cause: unknown): boolean {
  const msg = (
    cause instanceof Error ? cause.message : String(cause)
  ).toLowerCase()
  return (
    msg.includes('not found') ||
    msg.includes('terminal_not_found') ||
    msg.includes('no such terminal') ||
    msg.includes('missing terminal')
  )
}

function buildThreadLabels(
  project: ProjectRecord,
  thread: ProjectThreadRef,
  sessionLabel?: string,
): Record<string, string> {
  return {
    [PROJECT_LABEL_KEY]: project.slug,
    [PROJECT_ROLE_LABEL_KEY]: 'thread',
    [PROJECT_THREAD_LABEL_KEY]: thread.id,
    [PROJECT_ID_LABEL_KEY]: project.id,
    [HERDR_TITLE_LABEL]: thread.title,
    ...(thread.branch ? { [PROJECT_GIT_BRANCH_LABEL_KEY]: thread.branch } : {}),
    ...(thread.pinned ? { [HERDR_PINNED_LABEL]: '1' } : {}),
    ...(sessionLabel ? { [VELA_SESSION_LABEL_KEY]: sessionLabel } : {}),
  }
}

/**
 * Policy coordinator connecting `ProjectRuntime` idle/`Done` threads onto
 * `HerdrSleepService` + H2 `session-identity.ts` for safe 0-PTY reclamation
 * and instant `O(1)` wake on click or message.
 */
export class ProjectSleepPolicy {
  private readonly store: ProjectStore
  private readonly herdrClient: ProjectHerdrClient
  private readonly worktreeService: GitWorktreeService
  private readonly sleepService: ProjectSleepServiceAdapter | null
  private readonly launchOptions?: Omit<HerdrLaunchOptions, 'worktreeService'>
  private remoteApiProvider: ProjectRemoteApiProvider | null
  private readonly resolveActiveBinding: ProjectSessionBindingLookup | null
  private resolveSessionIdentity: ProjectSessionIdentityResolver | null
  private readonly persistedSessionLabels?: Set<string>
  private readonly isTerminalViewed?: (address: string) => boolean
  private readonly doneIdleMs: number
  private readonly idleThreadMs: number
  private readonly sweepIntervalMs: number
  private readonly maxSleepPerSweep: number
  private readonly now: () => number
  private readonly onEvent?: (event: ProjectSleepPolicyEvent) => void

  private readonly lastActiveMs = new Map<string, number>()
  private sweepTimer: ReturnType<typeof setInterval> | null = null
  private sweeping = false
  private disposed = false

  constructor(options: ProjectSleepPolicyOptions) {
    this.store = options.store
    this.herdrClient = options.herdrClient
    this.worktreeService = options.worktreeService
    this.sleepService = options.sleepService ?? null
    this.launchOptions = options.launchOptions
    this.remoteApiProvider = options.remoteApiProvider ?? null
    this.resolveActiveBinding = options.resolveActiveBinding ?? null
    this.resolveSessionIdentity = options.resolveSessionIdentity ?? null
    this.persistedSessionLabels = options.persistedSessionLabels
    this.isTerminalViewed = options.isTerminalViewed
    this.doneIdleMs = Math.max(0, options.doneIdleMs ?? DEFAULT_DONE_IDLE_MS)
    this.idleThreadMs = Math.max(
      0,
      options.idleThreadMs ?? DEFAULT_READY_IDLE_MS,
    )
    this.sweepIntervalMs = Math.max(
      0,
      options.sweepIntervalMs ?? DEFAULT_SWEEP_INTERVAL_MS,
    )
    this.maxSleepPerSweep = Math.max(
      1,
      options.maxSleepPerSweep ?? DEFAULT_MAX_SLEEP_PER_SWEEP,
    )
    this.now = options.now ?? Date.now
    this.onEvent = options.onEvent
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
    if (this.disposed || this.sweepTimer || this.sweepIntervalMs === 0) return
    this.sweepTimer = setInterval(() => {
      if (!this.disposed) {
        void this.sweepIdleThreads().catch(() => {})
      }
    }, this.sweepIntervalMs)
    this.sweepTimer.unref?.()
  }

  dispose(): void {
    this.disposed = true
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer)
      this.sweepTimer = null
    }
    this.lastActiveMs.clear()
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
      if (
        term.status?.state === 'working' ||
        term.status?.state === 'blocked'
      ) {
        this.lastActiveMs.set(term.address, Math.max(prev, nowMs))
      } else if (observed > prev) {
        this.lastActiveMs.set(term.address, observed)
      }
    }
  }

  private async persistThreadSessionLabel(
    slug: string,
    threadId: string,
    sessionLabel: string,
  ): Promise<void> {
    await this.store.mutateThreads(slug, (existing) => {
      const idx = existing.findIndex((item) => item.id === threadId)
      if (idx < 0) return { result: undefined }
      const cur = existing[idx]!
      if (cur.sessionLabel === sessionLabel) return { result: undefined }
      const next = [...existing]
      next[idx] = {
        ...cur,
        sessionLabel,
        updatedAt: Math.max(this.now(), cur.updatedAt + 1),
      }
      return { next, result: undefined }
    })
  }

  private async requireProjectThread(
    slug: string,
    threadId: string,
  ): Promise<{ project: ProjectRecord; thread: ProjectThreadRef }> {
    const project = await this.store.getProject(slug)
    if (!project) throw new Error(`Project "${slug}" does not exist.`)
    const thread = (await this.store.listThreads(project.slug)).find(
      (t) => t.id === threadId,
    )
    if (!thread) {
      throw new Error(
        `Thread "${threadId}" does not exist in project "${project.slug}".`,
      )
    }
    return { project, thread }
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
    const { project, thread } = await this.requireProjectThread(slug, threadId)

    const addr = thread.terminalAddress
    if (
      !options?.manual &&
      (thread.status === 'working' || thread.status === 'waiting_human')
    ) {
      return {
        slept: false,
        projectSlug: project.slug,
        threadId,
        terminalAddress: addr,
        reason: 'thread_active',
      }
    }

    const snapshot = this.herdrClient.getSnapshot()
    const terminal =
      snapshot.terminals.find((t) => t.address === addr) ??
      (await this.herdrClient.get(addr).catch(() => null))

    if (terminal && terminal.machine !== null) {
      return {
        slept: false,
        projectSlug: project.slug,
        threadId,
        terminalAddress: addr,
        reason: 'remote',
      }
    }

    if (
      terminal?.state === 'live' &&
      (terminal.status?.state === 'working' ||
        terminal.status?.state === 'blocked' ||
        terminal.status?.state === 'error')
    ) {
      return {
        slept: false,
        projectSlug: project.slug,
        threadId,
        terminalAddress: addr,
        reason: 'busy',
      }
    }

    if (!options?.manual && this.isTerminalViewed?.(addr)) {
      return {
        slept: false,
        projectSlug: project.slug,
        threadId,
        terminalAddress: addr,
        reason: 'viewed',
      }
    }

    if (snapshot.queues?.[addr]?.items.length) {
      return {
        slept: false,
        projectSlug: project.slug,
        threadId,
        terminalAddress: addr,
        reason: 'queued_messages',
      }
    }

    // Guarantee H2 canonical session identity + unconditional `vela.session` write-through
    // BEFORE releasing the PTY so O(1) recovery is airtight across exit and host restart.
    const resolvedIdentity = terminal
      ? await resolveAndWriteThroughIdentity(terminal, {
          resolveActiveBinding: this.resolveActiveBinding ?? undefined,
          resolveSessionIdentity: this.resolveSessionIdentity ?? undefined,
          labelTerminal: (target, labels) =>
            this.herdrClient.label(target, labels),
          persistedSessionLabels: this.persistedSessionLabels,
        })
      : parseSessionLabelIdentity(thread.sessionLabel)

    const sessionLabel =
      resolvedIdentity?.sessionLabel ?? thread.sessionLabel?.trim()
    if (!sessionLabel) {
      return {
        slept: false,
        projectSlug: project.slug,
        threadId,
        terminalAddress: addr,
        reason: 'no_session',
      }
    }

    await this.persistThreadSessionLabel(project.slug, thread.id, sessionLabel)

    if (terminal?.state === 'live') {
      if (this.sleepService) {
        const res = await this.sleepService.sleepTerminal(addr, {
          manual: options?.manual === true || thread.status === 'done',
        })
        if (!res.slept) {
          return {
            slept: false,
            projectSlug: project.slug,
            threadId,
            terminalAddress: addr,
            reason: res.reason,
          }
        }
        const sleptResult: Extract<ProjectSleepThreadResult, { slept: true }> =
          {
            slept: true,
            projectSlug: project.slug,
            threadId,
            terminalAddress: addr,
            sessionLabel,
            mode: 'sleep_service',
          }
        this.onEvent?.({ type: 'thread_slept', result: sleptResult })
        return sleptResult
      }

      if (!options?.reclaimZeroPty) {
        return {
          slept: false,
          projectSlug: project.slug,
          threadId,
          terminalAddress: addr,
          reason: 'sleep_service_unavailable',
        }
      }
      const reclaimErr = await this.reclaimTerminalZeroPty(addr, true)
      if (reclaimErr) {
        return {
          slept: false,
          projectSlug: project.slug,
          threadId,
          terminalAddress: addr,
          reason: reclaimErr,
        }
      }
    } else if (terminal && options?.reclaimZeroPty) {
      const reclaimErr = await this.reclaimTerminalZeroPty(addr, false)
      if (reclaimErr) {
        return {
          slept: false,
          projectSlug: project.slug,
          threadId,
          terminalAddress: addr,
          reason: reclaimErr,
        }
      }
    }

    const sleptResult: Extract<ProjectSleepThreadResult, { slept: true }> = {
      slept: true,
      projectSlug: project.slug,
      threadId,
      terminalAddress: addr,
      sessionLabel,
      mode: 'zero_pty',
    }
    this.onEvent?.({ type: 'thread_slept', result: sleptResult })
    return sleptResult
  }

  /** Sweeps idle / `Done` worker threads across all projects with `autoSleepIdleThreads: true`. */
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

      for (const project of projects) {
        if (this.disposed || slept.length >= this.maxSleepPerSweep) break
        if (!project.autoSleepIdleThreads) continue

        const threads = await this.store.listThreads(project.slug)
        for (const thread of threads) {
          if (this.disposed || slept.length >= this.maxSleepPerSweep) break
          if (thread.machine !== null) continue
          if (
            thread.status !== 'done' &&
            thread.status !== 'ready_for_review'
          ) {
            continue
          }
          const addr = thread.terminalAddress
          if (
            this.sleepService?.isSleeping(addr) ||
            snapshot.sleeping?.[addr]
          ) {
            continue
          }
          const term = terminalByAddr.get(addr)
          if (term?.state !== 'live') continue
          if (
            term.status?.state === 'working' ||
            term.status?.state === 'blocked' ||
            term.status?.state === 'error'
          ) {
            continue
          }

          const lastActive = Math.max(
            this.lastActiveMs.get(addr) ?? 0,
            term.status_ms ?? 0,
            term.created_ms ?? 0,
            thread.updatedAt,
          )
          const threshold =
            thread.status === 'done' ? this.doneIdleMs : this.idleThreadMs
          if (nowMs - lastActive < threshold) continue

          const outcome = await this.sleepThread(project.slug, thread.id)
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

  /**
   * Instant `O(1)` wake for a slept, exited (`--keep`), or 0-PTY reclaimed thread,
   * restoring project labels (`vela.project`, `vela.role`, `vela.thread`, `vela.session`)
   * and atomically updating `threads.json` when relaunched on a new terminal address.
   */
  async wakeThread(
    slug: string,
    threadId: string,
  ): Promise<ProjectWakeThreadResult> {
    const { project, thread } = await this.requireProjectThread(slug, threadId)

    const addr = thread.terminalAddress
    const snapshot = this.herdrClient.getSnapshot()
    const currentTerm =
      snapshot.terminals.find((t) => t.address === addr) ??
      (await this.herdrClient.get(addr).catch(() => null))

    // 1. Live `HerdrSleepService` sleep record -> wake through sleepService + restore project labels.
    if (this.sleepService?.isSleeping(addr) || snapshot.sleeping?.[addr]) {
      if (this.sleepService) {
        const wakeRes = await this.sleepService.wakeTerminal(addr)
        if (!wakeRes.woken) {
          return { woken: false, reason: wakeRes.reason }
        }
        const sessionLabel =
          wakeRes.terminal.labels[VELA_SESSION_LABEL_KEY]?.trim() ||
          thread.sessionLabel
        const relabeled = await this.herdrClient
          .label(
            wakeRes.terminal.address,
            buildThreadLabels(project, thread, sessionLabel),
          )
          .catch(() => wakeRes.terminal)
        const updatedThread = await this.updateThreadAddress(
          project.slug,
          thread.id,
          relabeled.address,
          sessionLabel,
        )
        this.touchActivity(relabeled.address)
        const result: Extract<ProjectWakeThreadResult, { woken: true }> = {
          woken: true,
          mode: 'sleep_service',
          thread: updatedThread,
          terminal: relabeled,
        }
        this.onEvent?.({
          type: 'thread_woken',
          projectSlug: project.slug,
          result,
        })
        return result
      }
    }

    // 2. Already live and not sleeping.
    if (currentTerm?.state === 'live') {
      this.touchActivity(currentTerm.address)
      return {
        woken: true,
        mode: 'already_live',
        thread,
        terminal: currentTerm,
      }
    }

    // 3. 0-PTY / finished `--keep` / host-restart O(1) recovery via H2 `vela.session`.
    const fromTerminal = currentTerm
      ? (
          await resolveProjectTerminalIdentity(currentTerm, {
            resolveActiveBinding: this.resolveActiveBinding ?? undefined,
            resolveSessionIdentity: this.resolveSessionIdentity ?? undefined,
          })
        ).identity
      : null
    const identity =
      fromTerminal ?? parseSessionLabelIdentity(thread.sessionLabel)
    if (!identity) {
      return { woken: false, reason: 'no_session' }
    }

    const sessionLabel =
      identity.sessionLabel ?? `${identity.engine}:id:${identity.sessionId}`
    const resumeArgv = buildResumedEngineArgv(
      identity.engine,
      identity.sessionId,
      [],
      identity.path,
    )
    const layout = this.store.layoutFor(project.slug)
    const remoteApi = this.remoteApiProvider
      ? await this.remoteApiProvider({
          project,
          threadId: thread.id,
          role: 'thread',
          machine: thread.machine,
        })
      : null
    const env = buildProjectEnv({
      project,
      threadId: thread.id,
      role: 'thread',
      projectsSockFile: this.store.root.projectsSockFile,
      remoteApi,
    })
    const matchedRepoPath = thread.repoId
      ? project.repos.find((r) => r.id === thread.repoId)?.path
      : undefined
    const wakeCwd =
      thread.worktreePath?.trim() ||
      thread.cwd?.trim() ||
      currentTerm?.foreground?.cwd?.trim() ||
      currentTerm?.cwd?.trim() ||
      matchedRepoPath?.trim() ||
      layout.projectDir
    const runInput: HerdrRunInput = {
      argv: resumeArgv,
      cwd: wakeCwd,
      ...(thread.machine ? { on: thread.machine } : {}),
      env,
      labels: buildThreadLabels(project, thread, sessionLabel),
      background: true,
      keep: true,
    }
    const spawned = await launchHerdrTerminal(this.herdrClient, runInput, {
      ...this.launchOptions,
      worktreeService: this.worktreeService,
    })

    const updatedThread = await this.updateThreadAddress(
      project.slug,
      thread.id,
      spawned.address,
      sessionLabel,
    )
    if (currentTerm && currentTerm.address !== spawned.address) {
      await this.herdrClient.rm?.(currentTerm.address).catch(() => {})
    }
    this.touchActivity(spawned.address)

    const result: Extract<ProjectWakeThreadResult, { woken: true }> = {
      woken: true,
      mode: 'zero_pty_resume',
      thread: updatedThread,
      terminal: spawned,
    }
    this.onEvent?.({ type: 'thread_woken', projectSlug: project.slug, result })
    return result
  }

  /** Wakes a sleeping Main Coordinator before sending a batched wake message. */
  async ensureMainAwake(slug: string): Promise<string | null> {
    const project = await this.store.getProject(slug)
    if (!project?.mainTerminalAddress) return null
    const addr = project.mainTerminalAddress
    if (!this.sleepService?.isSleeping(addr)) return addr

    const wakeRes = await this.sleepService.wakeTerminal(addr)
    if (!wakeRes.woken) return null
    const nextAddr = wakeRes.terminal.address
    if (nextAddr !== addr) {
      await this.herdrClient
        .label(nextAddr, {
          [PROJECT_LABEL_KEY]: project.slug,
          [PROJECT_ROLE_LABEL_KEY]: 'main',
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

  private async reclaimTerminalZeroPty(
    addr: string,
    isLive: boolean,
  ): Promise<string | null> {
    if ((isLive && !this.herdrClient.kill) || !this.herdrClient.rm) {
      return 'reclaim_unavailable'
    }
    if (isLive) {
      try {
        await this.herdrClient.kill!(addr)
      } catch (cause) {
        if (!isTerminalNotFoundError(cause)) return 'kill_failed'
      }
    }
    try {
      await this.herdrClient.rm(addr)
    } catch (cause) {
      if (!isTerminalNotFoundError(cause)) return 'rm_failed'
    }
    return null
  }

  private async updateThreadAddress(
    slug: string,
    threadId: string,
    nextAddress: string,
    sessionLabel?: string,
  ): Promise<ProjectThreadRef> {
    const updated = await this.store.mutateThreads(slug, (existing) => {
      const idx = existing.findIndex((item) => item.id === threadId)
      if (idx < 0) return { result: null }
      const cur = existing[idx]!
      const nextThread: ProjectThreadRef = {
        ...cur,
        terminalAddress: nextAddress,
        ...(sessionLabel ? { sessionLabel } : {}),
        updatedAt: Math.max(this.now(), cur.updatedAt + 1),
      }
      const next = [...existing]
      next[idx] = nextThread
      return { next, result: nextThread }
    })
    if (!updated) {
      throw new Error(
        `Thread "${threadId}" vanished while updating wake address.`,
      )
    }
    return updated
  }
}
