/**
 * Startup/reconcile token pruning and direct `HerdrSleepService` Project wake
 * delegation helpers for `ProjectRuntime` (#1284).
 */

import type {
  HerdrSnapshot,
  HerdrTerminal,
  HerdrWakeTerminalResult,
} from '../../shared/herdr.ts'
import {
  PROJECT_ID_LABEL_KEY,
  PROJECT_LABEL_KEY,
  PROJECT_MAIN_ARCHIVE_ROLE,
  PROJECT_READONLY_LABEL_KEY,
  PROJECT_ROLE_LABEL_KEY,
  PROJECT_THREAD_LABEL_KEY,
  type ProjectRecord,
  type ProjectThreadRef,
} from '../../shared/projects.ts'
import { isTerminalNotFoundError } from '../herdr/terminal-lifecycle/index.ts'
import type { ReconcileProjectsOptions, ReconcileResult } from './reconciler.ts'
import type { ProjectRpcAuthService } from './rpc-auth.ts'
import type { ProjectRuntimeHerdrHost } from './runtime-helpers.ts'
import type { ProjectSleepPolicy } from './sleep-policy.ts'
import {
  acquireProjectsControllerLock,
  type ProjectsControllerLock,
  type ProjectsControllerLockOptions,
} from './socket-lock.ts'
import type { ProjectStore } from './store.ts'

function isMissingProjectError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException)?.code
  if (code === 'ENOENT') return true
  const msg = error instanceof Error ? error.message : String(error)
  return msg.includes('does not exist')
}

export class ProjectThreadTokenTracker {
  private readonly idsByKey = new Map<string, Set<string>>()

  private key(projectSlug: string, threadId: string): string {
    return `${projectSlug}\0${threadId}`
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

  forgetToken(projectSlug: string, threadId: string, tokenId: string): void {
    const k = this.key(projectSlug, threadId)
    const set = this.idsByKey.get(k)
    if (!set) return
    set.delete(tokenId)
    if (set.size === 0) this.idsByKey.delete(k)
  }

  revokeSupersededThreadTokens(
    rpcAuth: ProjectRpcAuthService,
    projectSlug: string,
    threadId: string,
    keepTokenId: string,
  ): void {
    const k = this.key(projectSlug, threadId)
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
  const acquiredLock = await acquireProjectsControllerLock(input.store.root, {
    ...input.lockOptions,
    owner: input.controllerOwner,
  })
  if (input.isDisposed()) {
    await acquiredLock.release().catch(() => {})
    throw new Error('ProjectRuntime was disposed during start().')
  }
  input.onLockAcquired(acquiredLock)
  try {
    await input.rpcAuth.load()
    await pruneOfflineInvalidStartupTokens(input.store, input.rpcAuth)
    if (input.tokenTracker) {
      for (const claims of input.rpcAuth.listPendingStartupTokens()) {
        input.tokenTracker.recordClaims(claims)
      }
    }
  } catch (error) {
    input.onLockAcquired(null)
    await acquiredLock.release().catch(() => {})
    throw error
  }
  if (input.isDisposed()) {
    input.onLockAcquired(null)
    await input.rpcAuth.close().catch(() => {})
    await acquiredLock.release().catch(() => {})
    throw new Error('ProjectRuntime was disposed during start().')
  }
  return acquiredLock
}

/**
 * Validates restored persisted tokens against on-disk active projects before
 * MCP HTTP endpoints accept traffic (requires no `hc` connection).
 * Revokes any token belonging to an offline-deleted, archived, or recreated
 * (different `projectId`) project.
 */
async function pruneOfflineInvalidStartupTokens(
  store: ProjectStore,
  rpcAuth: ProjectRpcAuthService,
): Promise<number> {
  const pending = rpcAuth.listPendingStartupTokens()
  if (pending.length === 0) return 0
  const activeProjects = await store.listProjects({ includeArchived: false })
  const activeIdBySlug = new Map(activeProjects.map((p) => [p.slug, p.id]))
  let revoked = 0
  for (const claims of pending) {
    if (activeIdBySlug.get(claims.projectSlug) !== claims.projectId) {
      if (rpcAuth.revokeToken(claims.tokenId)) revoked++
    }
  }
  if (revoked > 0) {
    await rpcAuth.flush()
  }
  return revoked
}

/**
 * Reconciles active and startup-restored RPC tokens against a connected `hc`
 * snapshot without ever revoking a `(projectSlug, threadId)` that currently
 * has a live or sleeping terminal (protecting woken terminals when the prior
 * finished terminal's async `removed` event arrives late).
 */
export async function reconcileRpcTokensAfterPass(ctx: {
  snapshot: HerdrSnapshot
  result: ReconcileResult
  options?: ReconcileProjectsOptions
  store: ProjectStore
  rpcAuth: ProjectRpcAuthService
  reportBackgroundError: (cause: unknown) => void
}): Promise<void> {
  const liveOrSleepingKeys = new Set<string>()
  for (const term of ctx.snapshot.terminals) {
    if (term.state === 'live' || ctx.snapshot.sleeping?.[term.address]) {
      const slug = term.labels[PROJECT_LABEL_KEY]?.trim()
      const threadId = term.labels[PROJECT_THREAD_LABEL_KEY]?.trim()
      if (slug && threadId) {
        liveOrSleepingKeys.add(`${slug}\0${threadId}`)
      }
    }
  }

  let revokedAny = false
  for (const diff of ctx.result.projects) {
    for (const missing of diff.disappearedThreads) {
      if (liveOrSleepingKeys.has(`${diff.projectSlug}\0${missing.id}`)) continue
      if (ctx.rpcAuth.revokeThreadTokens(diff.projectSlug, missing.id) > 0) {
        revokedAny = true
      }
    }
  }
  for (const term of ctx.snapshot.terminals) {
    if (term.state === 'finished' && !ctx.snapshot.sleeping?.[term.address]) {
      const slug = term.labels[PROJECT_LABEL_KEY]?.trim()
      const threadId = term.labels[PROJECT_THREAD_LABEL_KEY]?.trim()
      if (slug && threadId && !liveOrSleepingKeys.has(`${slug}\0${threadId}`)) {
        if (ctx.rpcAuth.revokeThreadTokens(slug, threadId) > 0) {
          revokedAny = true
        }
      }
    }
  }

  if (
    ctx.snapshot.connection === 'connected' &&
    ctx.options?.includeArchived !== true
  ) {
    const pending = ctx.rpcAuth.listPendingStartupTokens()
    if (pending.length > 0) {
      const erroredSlugs = new Set(ctx.result.errors.map((e) => e.projectSlug))
      const diffBySlug = new Map(
        ctx.result.projects.map((p) => [p.projectSlug, p]),
      )
      const terminalByAddr = new Map(
        ctx.snapshot.terminals.map((t) => [t.address, t]),
      )
      const threadsBySlug = new Map<
        string,
        readonly ProjectThreadRef[] | null
      >()

      for (const claims of pending) {
        if (erroredSlugs.has(claims.projectSlug)) continue
        const diff = diffBySlug.get(claims.projectSlug)
        if (!diff || diff.projectId !== claims.projectId) {
          if (ctx.rpcAuth.revokeToken(claims.tokenId)) revokedAny = true
          continue
        }
        if (claims.role === 'main') {
          const mainAddr = diff.mainTerminalAddress
          const mainTerm = mainAddr ? terminalByAddr.get(mainAddr) : undefined
          const mainSleeping = Boolean(
            mainAddr && ctx.snapshot.sleeping?.[mainAddr],
          )
          if (
            (diff.mainStatus === 'live' || diff.mainStatus === 'reattached') &&
            mainTerm?.state === 'live' &&
            !mainSleeping
          ) {
            const liveMainThreadId =
              mainTerm.labels[PROJECT_THREAD_LABEL_KEY]?.trim()
            if (!liveMainThreadId || liveMainThreadId === claims.threadId) {
              ctx.rpcAuth.markStartupTokenVerified(claims.tokenId)
              continue
            }
          }
          if (ctx.rpcAuth.revokeToken(claims.tokenId)) revokedAny = true
          continue
        }

        let threads = threadsBySlug.get(claims.projectSlug)
        if (threads === undefined) {
          try {
            threads = await ctx.store.listThreads(claims.projectSlug)
          } catch (cause) {
            ctx.reportBackgroundError(cause)
            threads = null
          }
          threadsBySlug.set(claims.projectSlug, threads)
        }
        if (threads === null) continue

        const thread = threads.find((t) => t.id === claims.threadId)
        if (!thread) {
          if (ctx.rpcAuth.revokeToken(claims.tokenId)) revokedAny = true
          continue
        }
        if (
          thread.machine !== null &&
          diff.skippedRemoteMachines.includes(thread.machine)
        ) {
          continue
        }
        const term = terminalByAddr.get(thread.terminalAddress)
        const isSleeping = Boolean(
          ctx.snapshot.sleeping?.[thread.terminalAddress],
        )
        if (term?.state === 'live' && !isSleeping) {
          ctx.rpcAuth.markStartupTokenVerified(claims.tokenId)
          continue
        }
        if (ctx.rpcAuth.revokeToken(claims.tokenId)) revokedAny = true
      }
    }
  }

  if (revokedAny) {
    await ctx.rpcAuth.flush().catch((cause) => ctx.reportBackgroundError(cause))
  }
}

export async function resolveProjectWakeTarget(
  store: ProjectStore,
  snapshot: HerdrSnapshot,
  address: string,
  fallbackTerminal?: HerdrSnapshot['terminals'][number],
): Promise<
  | { kind: 'main'; project: ProjectRecord }
  | { kind: 'thread'; project: ProjectRecord; thread: ProjectThreadRef }
  | null
> {
  const snapTerm =
    snapshot.terminals.find((t) => t.address === address) ?? fallbackTerminal
  const labeledSlug = snapTerm?.labels[PROJECT_LABEL_KEY]?.trim()
  const labeledRole = snapTerm?.labels[PROJECT_ROLE_LABEL_KEY]?.trim()
  const isReadonlyMain =
    labeledRole === PROJECT_MAIN_ARCHIVE_ROLE ||
    snapTerm?.labels[PROJECT_READONLY_LABEL_KEY]?.trim() === '1'

  const checkProject = async (
    project: ProjectRecord,
  ): Promise<
    | { kind: 'main'; project: ProjectRecord }
    | { kind: 'thread'; project: ProjectRecord; thread: ProjectThreadRef }
    | null
  > => {
    if (project.mainTerminalAddress === address) {
      return { kind: 'main', project }
    }
    let threads: ProjectThreadRef[]
    try {
      threads = await store.listThreads(project.slug)
    } catch (error) {
      if (isMissingProjectError(error)) return null
      throw error
    }
    const matched = threads.find((t) => t.terminalAddress === address)
    if (matched) {
      return { kind: 'thread', project, thread: matched }
    }
    if (
      labeledSlug === project.slug &&
      labeledRole === 'main' &&
      !isReadonlyMain &&
      !(project.previousMainSessions ?? []).some(
        (entry) => entry.terminalAddress === address,
      )
    ) {
      const activeMainLive = Boolean(
        project.mainTerminalAddress &&
          snapshot.terminals.find(
            (t) => t.address === project.mainTerminalAddress,
          )?.state === 'live',
      )
      if (!activeMainLive) {
        return { kind: 'main', project }
      }
    }
    return null
  }

  // Fast path: inspect the labeled project directly when `vela.project` is present.
  if (labeledSlug) {
    const project = await store.getProject(labeledSlug).catch((error) => {
      if (isMissingProjectError(error)) return null
      const msg = error instanceof Error ? error.message : String(error)
      if (msg.includes('Invalid project slug')) return null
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
    if (labeledSlug) throw error
    return null
  }
  for (const project of projects) {
    if (project.slug === labeledSlug) continue
    try {
      const hit = await checkProject(project)
      if (hit) return hit
    } catch (error) {
      if (!isMissingProjectError(error)) continue
    }
  }
  return null
}

/**
 * Intercepts direct `HerdrSleepService.wakeTerminal()` / `ensureAwakeForSend()`
 * wakes targeting a Project Main or Worker terminal so they route through
 * `ProjectSleepPolicy` (re-minting `VELA_PROJECT_TOKEN`, restoring project env
 * and labels, and updating `project.json` / `threads.json`).
 */
export function createProjectSleepWakeDelegate(input: {
  isDisposed: () => boolean
  store: ProjectStore
  herdr: ProjectRuntimeHerdrHost
  sleepPolicy: ProjectSleepPolicy
  wakeThread: (
    slug: string,
    threadId: string,
  ) => Promise<
    | { woken: true; terminal: HerdrSnapshot['terminals'][number] }
    | { woken: false; reason: string }
  >
  onMainTerminalChanged?: (slug: string, address: string) => void
}): (address: string) => Promise<HerdrWakeTerminalResult | null> {
  return async (address: string): Promise<HerdrWakeTerminalResult | null> => {
    if (input.isDisposed()) return null
    const snapshot = input.herdr.client.getSnapshot()
    const target = await resolveProjectWakeTarget(
      input.store,
      snapshot,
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
      if (!nextAddr) {
        return { woken: false, reason: 'project_main_wake_failed' }
      }
      input.onMainTerminalChanged?.(target.project.slug, nextAddr)
      const terminal =
        input.herdr.client
          .getSnapshot()
          .terminals.find((t) => t.address === nextAddr) ??
        (await input.herdr.client.get(nextAddr).catch(() => null))
      if (terminal?.state === 'live') {
        return { woken: true, terminal }
      }
      return { woken: false, reason: 'not_sleeping' }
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

const PROJECT_IDENTITY_LABELS_CLEAR: Readonly<Record<string, string>> = {
  [PROJECT_LABEL_KEY]: '',
  [PROJECT_ROLE_LABEL_KEY]: '',
  [PROJECT_THREAD_LABEL_KEY]: '',
  [PROJECT_ID_LABEL_KEY]: '',
  [PROJECT_READONLY_LABEL_KEY]: '',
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
  state: PendingSupersededDetach,
): boolean {
  if (state.machine !== term.machine) return false
  if (
    state.createdMs > 0 &&
    term.created_ms > 0 &&
    term.created_ms !== state.createdMs
  ) {
    return false
  }
  if (state.identity && term.identity && term.identity !== state.identity) {
    return false
  }
  if (state.removeTerminal && term.state === 'live') {
    return false
  }
  if (state.clearLabels) {
    const termSlug = term.labels[PROJECT_LABEL_KEY]?.trim() || null
    const termThread = term.labels[PROJECT_THREAD_LABEL_KEY]?.trim() || null
    if (termSlug !== state.projectSlug) return false
    if (state.threadLabel !== null && termThread !== state.threadLabel) {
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

/**
 * Tracks superseded Project terminals whose `vela.project*` label removal or
 * finished-terminal cleanup failed transiently, masking them from
 * `reconcileProjects` and retrying detachment once the host/machine is
 * connected — fingerprinted by terminal instance so recycled `hc` addresses
 * after a fresh daemon restart are never touched.
 */
export function createSupersededTerminalDetacher(deps: {
  herdr: ProjectRuntimeHerdrHost
  sleepPolicy: ProjectSleepPolicy
  reportBackgroundError: (cause: unknown) => void
}): SupersededTerminalDetacher {
  const pending = new Map<string, PendingSupersededDetach>()

  const reportError = (action: string, address: string, cause: unknown) => {
    deps.reportBackgroundError(
      new Error(
        `Failed to ${action} superseded terminal "${address}": ${
          cause instanceof Error ? cause.message : String(cause)
        }`,
        { cause },
      ),
    )
  }

  const tryDetachAddress = async (
    address: string,
    state: PendingSupersededDetach,
  ): Promise<void> => {
    if (state.clearLabels) {
      try {
        await deps.herdr.client.label(address, {
          ...PROJECT_IDENTITY_LABELS_CLEAR,
        })
        state.clearLabels = false
      } catch (cause) {
        if (isTerminalNotFoundError(cause)) {
          pending.delete(address)
          return
        }
        reportError('clear Project labels on', address, cause)
        pending.set(address, state)
        return
      }
    }
    if (state.removeTerminal) {
      if (deps.herdr.client.rm) {
        try {
          await deps.herdr.client.rm(address)
          state.removeTerminal = false
          pending.delete(address)
          return
        } catch (cause) {
          if (isTerminalNotFoundError(cause)) {
            pending.delete(address)
            return
          }
          reportError('remove finished', address, cause)
          pending.set(address, state)
          return
        }
      }
      state.removeTerminal = false
    }
    if (!state.clearLabels && !state.removeTerminal) {
      pending.delete(address)
    } else {
      pending.set(address, state)
    }
  }

  return {
    async detach(
      sourceTerminal: HerdrTerminal,
      spawnedAddress: string,
    ): Promise<void> {
      deps.sleepPolicy.forgetSleepingTerminal(sourceTerminal.address)
      if (spawnedAddress === sourceTerminal.address) return
      const state: PendingSupersededDetach = {
        clearLabels: true,
        removeTerminal: sourceTerminal.state !== 'live',
        machine: sourceTerminal.machine,
        createdMs: sourceTerminal.created_ms,
        identity: sourceTerminal.identity,
        projectSlug: sourceTerminal.labels[PROJECT_LABEL_KEY]?.trim() || null,
        threadLabel:
          sourceTerminal.labels[PROJECT_THREAD_LABEL_KEY]?.trim() || null,
      }
      pending.set(sourceTerminal.address, state)
      await tryDetachAddress(sourceTerminal.address, state)
    },
    forgetAddress(address: string): void {
      pending.delete(address)
    },
    isPendingSuperseded(terminal: HerdrTerminal): boolean {
      const state = pending.get(terminal.address)
      return Boolean(state && matchesSupersededTerminal(terminal, state))
    },
    async prepareReconcileSnapshot(
      snapshot: HerdrSnapshot,
    ): Promise<HerdrSnapshot> {
      if (pending.size === 0 || snapshot.connection !== 'connected') {
        return snapshot
      }
      const connectedMachines = new Set(
        snapshot.machines
          .filter((m) => m.state === 'connected')
          .map((m) => m.name),
      )
      const maskedLabels = new Set<string>()
      const maskedRemoved = new Set<string>()
      for (const [address, state] of [...pending.entries()]) {
        const machineConnected =
          state.machine === null || connectedMachines.has(state.machine)
        const term = snapshot.terminals.find((t) => t.address === address)
        if (!term) {
          if (machineConnected) pending.delete(address)
          continue
        }
        if (!matchesSupersededTerminal(term, state)) {
          pending.delete(address)
          continue
        }
        maskedLabels.add(address)
        if (state.removeTerminal) maskedRemoved.add(address)
        if (machineConnected) {
          await tryDetachAddress(address, state)
        }
      }
      if (maskedLabels.size === 0 && maskedRemoved.size === 0) return snapshot
      return {
        ...snapshot,
        terminals: snapshot.terminals
          .filter((t) => !maskedRemoved.has(t.address))
          .map((t) => {
            if (!maskedLabels.has(t.address)) return t
            const nextLabels = { ...t.labels }
            for (const key of Object.keys(PROJECT_IDENTITY_LABELS_CLEAR)) {
              delete nextLabels[key]
            }
            return { ...t, labels: nextLabels }
          }),
      }
    },
    clear(): void {
      pending.clear()
    },
  }
}
