/**
 * Startup/reconcile token pruning, superseded-terminal detachment masking, and
 * direct `HerdrSleepService` Project wake delegation helpers (#1284).
 */

import type {
  HerdrSnapshot,
  HerdrTerminal,
  HerdrWakeTerminalResult,
} from '../../shared/herdr.ts'
import {
  PROJECT_ID_LABEL_KEY,
  PROJECT_LABEL_KEY,
  PROJECT_READONLY_LABEL_KEY,
  PROJECT_ROLE_LABEL_KEY,
  PROJECT_THREAD_LABEL_KEY,
  type ProjectRecord,
  type ProjectThreadRef,
} from '../../shared/projects.ts'
import { isTerminalNotFoundError } from '../herdr/terminal-lifecycle/index.ts'
import type {
  ProjectRuntimeEvent,
  ProjectRuntimeHerdrHost,
} from './project-context.ts'
import {
  collectWaitingHumanFailureWakes,
  filterFreshReconcileWakes,
  type ProjectSessionIdentityResolver,
  type ReconcileProjectsOptions,
  type ReconcileResult,
  type ReconcileWakeEvent,
  reconcileProjects,
} from './reconciler.ts'
import type { ProjectRpcAuthService } from './rpc-auth.ts'
import type { ProjectSleepPolicy } from './sleep-policy.ts'
import {
  acquireProjectsControllerLock,
  type ProjectsControllerLock,
  type ProjectsControllerLockOptions,
} from './socket-lock.ts'
import type { ProjectStore } from './store.ts'
import { parseProjectTerminalLabels } from './thread-status.ts'

const PROJECT_IDENTITY_LABELS_CLEAR: Readonly<Record<string, string>> = {
  [PROJECT_LABEL_KEY]: '',
  [PROJECT_ROLE_LABEL_KEY]: '',
  [PROJECT_THREAD_LABEL_KEY]: '',
  [PROJECT_ID_LABEL_KEY]: '',
  [PROJECT_READONLY_LABEL_KEY]: '',
}

function isMissingProjectError(error: unknown): boolean {
  if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return true
  return (error instanceof Error ? error.message : String(error)).includes(
    'does not exist',
  )
}

export class ProjectThreadTokenTracker {
  private readonly idsByKey = new Map<string, Set<string>>()

  private key(slug: string, threadId: string): string {
    return `${slug}\0${threadId}`
  }

  recordClaims(claims: {
    tokenId: string
    projectSlug: string
    threadId: string
  }): void {
    const k = this.key(claims.projectSlug, claims.threadId)
    let set = this.idsByKey.get(k)
    if (!set) {
      set = new Set()
      this.idsByKey.set(k, set)
    }
    set.add(claims.tokenId)
  }

  recordRawToken(
    rpcAuth: ProjectRpcAuthService,
    rawToken: string | undefined,
  ): string | null {
    const claims = rpcAuth.verifyToken(rawToken)
    if (!claims) return null
    this.recordClaims(claims)
    return claims.tokenId
  }

  forgetToken(slug: string, threadId: string, tokenId: string): void {
    const k = this.key(slug, threadId)
    const set = this.idsByKey.get(k)
    if (!set) return
    set.delete(tokenId)
    if (set.size === 0) this.idsByKey.delete(k)
  }

  revokeSupersededThreadTokens(
    rpcAuth: ProjectRpcAuthService,
    slug: string,
    threadId: string,
    keepTokenId: string,
  ): void {
    const k = this.key(slug, threadId)
    const existing = this.idsByKey.get(k)
    if (!existing) return
    for (const tokenId of [...existing]) {
      if (tokenId === keepTokenId) continue
      rpcAuth.revokeToken(tokenId)
      existing.delete(tokenId)
    }
    if (existing.size === 0) this.idsByKey.delete(k)
  }
}

export async function acquireAndInitRuntimeLock(input: {
  store: ProjectStore
  rpcAuth: ProjectRpcAuthService
  tokenTracker?: ProjectThreadTokenTracker
  lockOptions?: Omit<ProjectsControllerLockOptions, 'owner'>
  controllerOwner: string
  isDisposed: () => boolean
  onLockAcquired: (lock: ProjectsControllerLock | null) => void
}): Promise<ProjectsControllerLock> {
  const lock = await acquireProjectsControllerLock(input.store.root, {
    ...input.lockOptions,
    owner: input.controllerOwner,
  })
  if (input.isDisposed()) {
    await lock.release().catch(() => {})
    throw new Error('ProjectRuntime was disposed during start().')
  }
  input.onLockAcquired(lock)
  try {
    await input.rpcAuth.load()
    const pending = input.rpcAuth.listPendingStartupTokens()
    if (pending.length > 0) {
      const activeIds = new Map(
        (await input.store.listProjects({ includeArchived: false })).map(
          (p) => [p.slug, p.id],
        ),
      )
      let revoked = 0
      for (const c of pending) {
        if (activeIds.get(c.projectSlug) !== c.projectId) {
          if (input.rpcAuth.revokeToken(c.tokenId)) revoked++
        }
      }
      if (revoked > 0) await input.rpcAuth.flush()
    }
    if (input.tokenTracker) {
      for (const c of input.rpcAuth.listPendingStartupTokens()) {
        input.tokenTracker.recordClaims(c)
      }
    }
  } catch (error) {
    input.onLockAcquired(null)
    await lock.release().catch(() => {})
    throw error
  }
  if (input.isDisposed()) {
    input.onLockAcquired(null)
    await input.rpcAuth.close().catch(() => {})
    await lock.release().catch(() => {})
    throw new Error('ProjectRuntime was disposed during start().')
  }
  return lock
}

async function reconcileRpcTokensAfterPass(ctx: {
  snapshot: HerdrSnapshot
  result: ReconcileResult
  options?: ReconcileProjectsOptions
  store: ProjectStore
  rpcAuth: ProjectRpcAuthService
  reportBackgroundError: (cause: unknown) => void
}): Promise<void> {
  const liveOrSleeping = new Set<string>()
  for (const term of ctx.snapshot.terminals) {
    if (term.state === 'live' || ctx.snapshot.sleeping?.[term.address]) {
      const { projectSlug, threadId } = parseProjectTerminalLabels(term)
      if (projectSlug && threadId)
        liveOrSleeping.add(`${projectSlug}\0${threadId}`)
    }
  }

  let revokedAny = false
  for (const diff of ctx.result.projects) {
    for (const missing of diff.disappearedThreads) {
      if (liveOrSleeping.has(`${diff.projectSlug}\0${missing.id}`)) continue
      if (ctx.rpcAuth.revokeThreadTokens(diff.projectSlug, missing.id) > 0) {
        revokedAny = true
      }
    }
  }
  for (const term of ctx.snapshot.terminals) {
    if (term.state === 'finished' && !ctx.snapshot.sleeping?.[term.address]) {
      const { projectSlug, threadId } = parseProjectTerminalLabels(term)
      if (
        projectSlug &&
        threadId &&
        !liveOrSleeping.has(`${projectSlug}\0${threadId}`) &&
        ctx.rpcAuth.revokeThreadTokens(projectSlug, threadId) > 0
      ) {
        revokedAny = true
      }
    }
  }

  if (
    ctx.snapshot.connection === 'connected' &&
    ctx.options?.includeArchived !== true
  ) {
    const pending = ctx.rpcAuth.listPendingStartupTokens()
    if (pending.length > 0) {
      const errored = new Set(ctx.result.errors.map((e) => e.projectSlug))
      const diffBySlug = new Map(
        ctx.result.projects.map((p) => [p.projectSlug, p]),
      )
      const termByAddr = new Map(
        ctx.snapshot.terminals.map((t) => [t.address, t]),
      )
      const threadsBySlug = new Map<
        string,
        readonly ProjectThreadRef[] | null
      >()

      for (const c of pending) {
        if (errored.has(c.projectSlug)) continue
        const diff = diffBySlug.get(c.projectSlug)
        if (!diff || diff.projectId !== c.projectId) {
          if (ctx.rpcAuth.revokeToken(c.tokenId)) revokedAny = true
          continue
        }
        if (c.role === 'main') {
          const mainAddr = diff.mainTerminalAddress
          const mainTerm = mainAddr ? termByAddr.get(mainAddr) : undefined
          if (
            (diff.mainStatus === 'live' || diff.mainStatus === 'reattached') &&
            mainTerm?.state === 'live' &&
            !(mainAddr && ctx.snapshot.sleeping?.[mainAddr])
          ) {
            const liveTid = mainTerm.labels[PROJECT_THREAD_LABEL_KEY]?.trim()
            if (!liveTid || liveTid === c.threadId) {
              ctx.rpcAuth.markStartupTokenVerified(c.tokenId)
              continue
            }
          }
          if (ctx.rpcAuth.revokeToken(c.tokenId)) revokedAny = true
          continue
        }

        let threads = threadsBySlug.get(c.projectSlug)
        if (threads === undefined) {
          try {
            threads = await ctx.store.listThreads(c.projectSlug)
          } catch (cause) {
            ctx.reportBackgroundError(cause)
            threads = null
          }
          threadsBySlug.set(c.projectSlug, threads)
        }
        if (threads === null) continue
        const thread = threads.find((t) => t.id === c.threadId)
        if (!thread) {
          if (ctx.rpcAuth.revokeToken(c.tokenId)) revokedAny = true
          continue
        }
        if (
          thread.machine !== null &&
          diff.skippedRemoteMachines.includes(thread.machine)
        ) {
          continue
        }
        const term = termByAddr.get(thread.terminalAddress)
        if (
          term?.state === 'live' &&
          !ctx.snapshot.sleeping?.[thread.terminalAddress]
        ) {
          ctx.rpcAuth.markStartupTokenVerified(c.tokenId)
          continue
        }
        if (ctx.rpcAuth.revokeToken(c.tokenId)) revokedAny = true
      }
    }
  }

  if (revokedAny) {
    await ctx.rpcAuth.flush().catch((cause) => ctx.reportBackgroundError(cause))
  }
}

export async function runProjectReconcilePass(ctx: {
  snapshot: HerdrSnapshot
  options?: ReconcileProjectsOptions
  throwOnProjectErrors: boolean
  isDisposed: () => boolean
  store: ProjectStore
  herdr: ProjectRuntimeHerdrHost
  rpcAuth: ProjectRpcAuthService
  now: () => number
  resolveSessionIdentity: ProjectSessionIdentityResolver | null
  persistedSessionLabels: Set<string>
  isThreadTurnStalled?: ReconcileProjectsOptions['isThreadTurnStalled']
  activeWakeKeyByThread: Map<string, string>
  onReconciled: (result: ReconcileResult) => void
  onFreshReconcileWakes: (
    events: readonly ReconcileWakeEvent[],
  ) => Promise<void>
  emit: (event: ProjectRuntimeEvent) => void
  reportBackgroundError: (cause: unknown) => void
}): Promise<ReconcileResult | null> {
  if (ctx.isDisposed()) return null
  const result = await reconcileProjects(ctx.store, ctx.snapshot, {
    now: ctx.now,
    resolveActiveBinding: ctx.herdr.transcriptService?.resolveActiveBinding
      ? (a) => ctx.herdr.transcriptService!.resolveActiveBinding!(a)
      : undefined,
    resolveSessionIdentity: ctx.resolveSessionIdentity ?? undefined,
    labelTerminal: (addr, labels) => ctx.herdr.client.label(addr, labels),
    persistedSessionLabels: ctx.persistedSessionLabels,
    isThreadTurnStalled: ctx.isThreadTurnStalled,
    ...ctx.options,
  })
  if (ctx.isDisposed()) return result
  ctx.onReconciled(result)
  ctx.emit({ type: 'reconciled', result })
  const waitingWakes = await collectWaitingHumanFailureWakes({
    result,
    snapshot: ctx.snapshot,
    store: ctx.store,
    activeWakeKeyByThread: ctx.activeWakeKeyByThread,
    now: ctx.now(),
  })
  const freshWakes = filterFreshReconcileWakes(
    result,
    ctx.snapshot,
    ctx.activeWakeKeyByThread,
    waitingWakes,
  )
  await reconcileRpcTokensAfterPass({
    snapshot: ctx.snapshot,
    result,
    options: ctx.options,
    store: ctx.store,
    rpcAuth: ctx.rpcAuth,
    reportBackgroundError: ctx.reportBackgroundError,
  })
  if (freshWakes.length > 0) {
    ctx.emit({ type: 'wake_events', events: freshWakes })
    await ctx
      .onFreshReconcileWakes(freshWakes)
      .catch((c) => ctx.reportBackgroundError(c))
  }
  if (result.errors.length > 0) {
    const err = new Error(
      `Failed to reconcile project(s): ${result.errors.map((e) => `${e.projectSlug}: ${e.message}`).join('; ')}`,
    )
    if (ctx.throwOnProjectErrors) throw err
    ctx.reportBackgroundError(err)
  }
  return result
}

export async function resolveProjectWakeTarget(
  store: ProjectStore,
  snapshot: HerdrSnapshot,
  address: string,
  fallbackTerminal?: HerdrTerminal,
): Promise<
  | { kind: 'main'; project: ProjectRecord }
  | { kind: 'thread'; project: ProjectRecord; thread: ProjectThreadRef }
  | null
> {
  const snapTerm =
    snapshot.terminals.find((t) => t.address === address) ?? fallbackTerminal
  const labels = snapTerm ? parseProjectTerminalLabels(snapTerm) : null

  const checkProject = async (project: ProjectRecord) => {
    if (project.mainTerminalAddress === address) {
      return { kind: 'main' as const, project }
    }
    let threads: ProjectThreadRef[]
    try {
      threads = await store.listThreads(project.slug)
    } catch (error) {
      if (isMissingProjectError(error)) return null
      throw error
    }
    const matched = threads.find((t) => t.terminalAddress === address)
    if (matched) return { kind: 'thread' as const, project, thread: matched }
    if (
      labels?.projectSlug === project.slug &&
      labels.role === 'main' &&
      !labels.isReadonlyArchive &&
      !(project.previousMainSessions ?? []).some(
        (e) => e.terminalAddress === address,
      )
    ) {
      const activeMainLive = Boolean(
        project.mainTerminalAddress &&
          snapshot.terminals.find(
            (t) => t.address === project.mainTerminalAddress,
          )?.state === 'live',
      )
      if (!activeMainLive) return { kind: 'main' as const, project }
    }
    return null
  }

  if (labels?.projectSlug) {
    const project = await store
      .getProject(labels.projectSlug)
      .catch((error) => {
        if (
          isMissingProjectError(error) ||
          (error instanceof Error &&
            error.message.includes('Invalid project slug'))
        ) {
          return null
        }
        throw error
      })
    if (project) {
      const hit = await checkProject(project)
      if (hit) return hit
    }
  }

  let projects: ProjectRecord[]
  try {
    projects = await store.listProjects({ includeArchived: true })
  } catch (error) {
    if (labels?.projectSlug) throw error
    return null
  }
  for (const project of projects) {
    if (project.slug === labels?.projectSlug) continue
    try {
      const hit = await checkProject(project)
      if (hit) return hit
    } catch (error) {
      if (!isMissingProjectError(error)) continue
    }
  }
  return null
}

export function createProjectSleepWakeDelegate(input: {
  isDisposed: () => boolean
  store: ProjectStore
  herdr: ProjectRuntimeHerdrHost
  sleepPolicy: ProjectSleepPolicy
  wakeThread: (
    slug: string,
    threadId: string,
  ) => Promise<
    { woken: true; terminal: HerdrTerminal } | { woken: false; reason: string }
  >
  onMainTerminalChanged?: (slug: string, address: string) => void
}): (address: string) => Promise<HerdrWakeTerminalResult | null> {
  return async (address) => {
    if (input.isDisposed()) return null
    const target = await resolveProjectWakeTarget(
      input.store,
      input.herdr.client.getSnapshot(),
      address,
    )
    if (!target) return null
    if (target.project.archived) {
      return { woken: false, reason: 'project_archived' }
    }
    if (target.kind === 'main') {
      const nextAddr = await input.sleepPolicy.ensureMainAwake(
        target.project.slug,
      )
      if (!nextAddr) return { woken: false, reason: 'project_main_wake_failed' }
      input.onMainTerminalChanged?.(target.project.slug, nextAddr)
      const terminal =
        input.herdr.client
          .getSnapshot()
          .terminals.find((t) => t.address === nextAddr) ??
        (await input.herdr.client.get(nextAddr).catch(() => null))
      return terminal?.state === 'live'
        ? { woken: true, terminal }
        : { woken: false, reason: 'not_sleeping' }
    }
    const woken = await input.wakeThread(target.project.slug, target.thread.id)
    if (woken.woken && woken.terminal.state === 'live') {
      return { woken: true, terminal: woken.terminal }
    }
    return {
      woken: false,
      reason: woken.woken ? 'not_sleeping' : woken.reason,
    }
  }
}

type PendingSupersededDetach = {
  clearLabels: boolean
  removeTerminal: boolean
  machine: string | null
  createdMs: number
  identity: string
  projectSlug: string | null
  threadLabel: string | null
}

function matchesSupersededTerminal(
  term: HerdrTerminal,
  s: PendingSupersededDetach,
): boolean {
  if (s.machine !== term.machine) return false
  if (
    s.createdMs > 0 &&
    term.created_ms > 0 &&
    term.created_ms !== s.createdMs
  ) {
    return false
  }
  if (s.identity && term.identity && term.identity !== s.identity) return false
  if (s.removeTerminal && term.state === 'live') return false
  if (s.clearLabels) {
    const l = parseProjectTerminalLabels(term)
    if ((l.projectSlug || null) !== s.projectSlug) return false
    if (s.threadLabel !== null && (l.threadId || null) !== s.threadLabel) {
      return false
    }
  }
  return true
}

export type SupersededTerminalDetacher = {
  detach(sourceTerminal: HerdrTerminal, spawnedAddress: string): Promise<void>
  forgetAddress(address: string): void
  isPendingSuperseded(terminal: HerdrTerminal): boolean
  prepareReconcileSnapshot(snapshot: HerdrSnapshot): Promise<HerdrSnapshot>
  clear(): void
}

export function createSupersededTerminalDetacher(deps: {
  herdr: ProjectRuntimeHerdrHost
  sleepPolicy: ProjectSleepPolicy
  reportBackgroundError: (cause: unknown) => void
}): SupersededTerminalDetacher {
  const pending = new Map<string, PendingSupersededDetach>()
  const report = (action: string, addr: string, cause: unknown) =>
    deps.reportBackgroundError(
      new Error(
        `Failed to ${action} superseded terminal "${addr}": ${cause instanceof Error ? cause.message : String(cause)}`,
        { cause },
      ),
    )

  const tryDetach = async (addr: string, s: PendingSupersededDetach) => {
    if (s.clearLabels) {
      try {
        await deps.herdr.client.label(addr, {
          ...PROJECT_IDENTITY_LABELS_CLEAR,
        })
        s.clearLabels = false
      } catch (cause) {
        if (isTerminalNotFoundError(cause)) {
          pending.delete(addr)
          return
        }
        report('clear Project labels on', addr, cause)
        pending.set(addr, s)
        return
      }
    }
    if (s.removeTerminal) {
      if (deps.herdr.client.rm) {
        try {
          await deps.herdr.client.rm(addr)
          s.removeTerminal = false
          pending.delete(addr)
          return
        } catch (cause) {
          if (isTerminalNotFoundError(cause)) {
            pending.delete(addr)
            return
          }
          report('remove finished', addr, cause)
          pending.set(addr, s)
          return
        }
      }
      s.removeTerminal = false
    }
    if (!s.clearLabels && !s.removeTerminal) pending.delete(addr)
    else pending.set(addr, s)
  }

  return {
    async detach(sourceTerminal, spawnedAddress) {
      deps.sleepPolicy.forgetSleepingTerminal(sourceTerminal.address)
      if (spawnedAddress === sourceTerminal.address) return
      const l = parseProjectTerminalLabels(sourceTerminal)
      const s: PendingSupersededDetach = {
        clearLabels: true,
        removeTerminal: sourceTerminal.state !== 'live',
        machine: sourceTerminal.machine,
        createdMs: sourceTerminal.created_ms,
        identity: sourceTerminal.identity,
        projectSlug: l.projectSlug || null,
        threadLabel: l.threadId || null,
      }
      pending.set(sourceTerminal.address, s)
      await tryDetach(sourceTerminal.address, s)
    },
    forgetAddress: (addr) => {
      pending.delete(addr)
    },
    isPendingSuperseded(term) {
      const s = pending.get(term.address)
      return Boolean(s && matchesSupersededTerminal(term, s))
    },
    async prepareReconcileSnapshot(snapshot) {
      if (pending.size === 0 || snapshot.connection !== 'connected') {
        return snapshot
      }
      const connected = new Set(
        snapshot.machines
          .filter((m) => m.state === 'connected')
          .map((m) => m.name),
      )
      const maskedLabels = new Set<string>()
      const maskedRemoved = new Set<string>()
      for (const [addr, s] of [...pending.entries()]) {
        const up = s.machine === null || connected.has(s.machine)
        const term = snapshot.terminals.find((t) => t.address === addr)
        if (!term) {
          if (up) pending.delete(addr)
          continue
        }
        if (!matchesSupersededTerminal(term, s)) {
          pending.delete(addr)
          continue
        }
        maskedLabels.add(addr)
        if (s.removeTerminal) maskedRemoved.add(addr)
        if (up) await tryDetach(addr, s)
      }
      if (maskedLabels.size === 0 && maskedRemoved.size === 0) return snapshot
      return {
        ...snapshot,
        terminals: snapshot.terminals
          .filter((t) => !maskedRemoved.has(t.address))
          .map((t) => {
            if (!maskedLabels.has(t.address)) return t
            const labels = { ...t.labels }
            for (const k of Object.keys(PROJECT_IDENTITY_LABELS_CLEAR)) {
              delete labels[k]
            }
            return { ...t, labels }
          }),
      }
    },
    clear: () => pending.clear(),
  }
}
