/**
 * Subsystem composition factory and runtime thread/reconcile operations for
 * `ProjectRuntime`, consolidated around a single `ManagedTerminalLifecycle`
 * owner lease registration.
 */

import { randomUUID } from 'node:crypto'
import type { HerdrSnapshot, HerdrTerminal } from '../../shared/herdr.ts'
import {
  PROJECT_LABEL_KEY,
  type ProjectRecord,
  type ProjectThreadRef,
} from '../../shared/projects.ts'
import { isTerminalNotFoundError } from '../herdr/terminal-lifecycle/index.ts'
import { ProjectHandoffService } from './handoff.ts'
import { ProjectLauncher } from './launcher.ts'
import { ProjectLibraryService } from './library-service.ts'
import { ProjectMemoryService } from './memory-service.ts'
import { ProjectOrchestrator } from './orchestrator.ts'
import { ProjectP2PGateway } from './p2p-gateway.ts'
import {
  type ProjectSessionIdentityResolver,
  type ReconcileProjectsOptions,
  type ReconcileResult,
  type ReconcileWakeEvent,
  reconcileProjects,
} from './reconciler.ts'
import { ProjectRoutinesService } from './routines-service.ts'
import { ProjectRpcAuthService } from './rpc-auth.ts'
import {
  createProjectSleepWakeDelegate,
  ProjectThreadTokenTracker,
  reconcileRpcTokensAfterPass,
} from './rpc-auth-reconcile.ts'
import {
  collectWaitingHumanFailureWakes,
  deliverViaProjectHerdrHost,
  filterFreshReconcileWakes,
  type ProjectHarnessCallbacks,
  type ProjectRuntimeEvent,
  type ProjectRuntimeHerdrHost,
  type ProjectRuntimeOptions,
} from './runtime-helpers.ts'
import { ProjectSleepPolicy } from './sleep-policy.ts'
import { ProjectStore } from './store.ts'
import { createProjectTerminalOwnerLease } from './terminal-replacement.ts'
import { ProjectV3Harness } from './v3-harness.ts'
import { ProjectWorktreeGcService } from './worktree-gc.ts'

export type ProjectRuntimeSubsystems = {
  store: ProjectStore
  memoryService: ProjectMemoryService
  libraryService: ProjectLibraryService
  rpcAuth: ProjectRpcAuthService
  launcher: ProjectLauncher
  handoff: ProjectHandoffService
  sleepPolicy: ProjectSleepPolicy
  worktreeGc: ProjectWorktreeGcService
  orchestrator: ProjectOrchestrator
  v3: ProjectV3Harness
  routines: ProjectRoutinesService
  p2pGateway: ProjectP2PGateway
  attachHerdrLifecycle: () => () => void
  prepareReconcileSnapshot: (snapshot: HerdrSnapshot) => Promise<HerdrSnapshot>
  clearPendingDetach: () => void
  tokenTracker: ProjectThreadTokenTracker
  setRemoteApiBaseUrl: (url: string | null) => void
  getRemoteApiBaseUrl: () => string | null
}

export function createProjectRuntimeSubsystems(
  input: ProjectHarnessCallbacks & {
    options: ProjectRuntimeOptions
    isDisposed: () => boolean
    now: () => number
    persistedSessionLabels: Set<string>
    serializeMainWake: <T>(fn: () => Promise<T>) => Promise<T>
    emit: (event: ProjectRuntimeEvent) => void
    reportBackgroundError: (cause: unknown) => void
  },
): ProjectRuntimeSubsystems {
  const {
    options,
    now,
    persistedSessionLabels,
    launchMain,
    spawnThread,
    proposeThreads,
    resolveThread,
    serializeMainWake,
    emit,
    reportBackgroundError,
  } = input
  const herdr = options.herdr
  const store = options.store ?? new ProjectStore(options.paths)
  const memoryService =
    options.memoryService ??
    new ProjectMemoryService({
      ...options.paths,
      ...options.memoryOptions,
      store,
    })
  const libraryService =
    options.libraryService ??
    new ProjectLibraryService({
      ...options.paths,
      ...options.libraryOptions,
      store,
    })
  const rpcAuth =
    options.rpcAuth ??
    new ProjectRpcAuthService({
      now,
      storage: {
        filePath: store.root.rpcTokensFile,
        rootBoundary: store.root.agentDir,
      },
      onPersistError: reportBackgroundError,
    })
  const tokenTracker = new ProjectThreadTokenTracker()
  let remoteApiBaseUrl: string | null = options.remoteApiBaseUrl?.trim() || null

  const mintAndFlush = async (ctx: {
    project: { id: string; slug: string }
    threadId: string
    role: 'main' | 'thread'
  }): Promise<string> => {
    const minted = rpcAuth.mintToken({
      projectId: ctx.project.id,
      projectSlug: ctx.project.slug,
      threadId: ctx.threadId,
      role: ctx.role,
    })
    try {
      await rpcAuth.flush()
    } catch (error) {
      rpcAuth.revokeToken(minted.claims.tokenId)
      throw error
    }
    tokenTracker.recordClaims(minted.claims)
    return minted.token
  }

  const resolveActiveBinding = herdr.transcriptService?.resolveActiveBinding
    ? (addr: string) => herdr.transcriptService!.resolveActiveBinding!(addr)
    : null
  const idGenerator =
    options.idGenerator ?? (() => randomUUID().replaceAll('-', '').slice(0, 12))

  let v3!: ProjectV3Harness
  let orchestrator!: ProjectOrchestrator
  let p2pGateway!: ProjectP2PGateway

  const mcpSessionProvider: ProjectLauncher['mcpSessionProvider'] = (ctx) =>
    v3.mcpSessionProvider(ctx)
  const revokeThreadTokens = (projectSlug: string, threadId: string) => {
    rpcAuth.revokeThreadTokens(projectSlug, threadId)
  }
  const onThreadRolledBack = ({
    projectSlug,
    threadId,
  }: {
    projectSlug: string
    threadId: string
  }) => revokeThreadTokens(projectSlug, threadId)

  const sharedIdentity = {
    resolveActiveBinding,
    resolveSessionIdentity: options.resolveSessionIdentity ?? null,
    persistedSessionLabels,
    now,
  }
  const sharedLaunch = {
    store,
    herdrClient: herdr.client,
    worktreeService: herdr.worktreeService,
    launchOptions: options.launchOptions,
    getDefaultBypassPermissions: options.getDefaultBypassPermissions,
    getDefaultInjectHostContext: options.getDefaultInjectHostContext,
    mcpSessionProvider,
  }

  const launcher = new ProjectLauncher({
    ...sharedLaunch,
    ...sharedIdentity,
    libraryService,
    onLaunchRolledBack: onThreadRolledBack,
    idGenerator,
  })
  const handoff = new ProjectHandoffService({
    store,
    launcher,
    herdrClient: herdr.client,
    terminalLifecycle: herdr.terminalLifecycle ?? null,
    onMainRolledBack: onThreadRolledBack,
    ...sharedIdentity,
    idGenerator,
  })
  const sleepPolicy = new ProjectSleepPolicy({
    ...sharedLaunch,
    ...sharedIdentity,
    terminalLifecycle: herdr.terminalLifecycle ?? null,
    sleepService: herdr.sleepService ?? null,
    onRevokeThreadTokens: revokeThreadTokens,
    onRevokeMainTokens: (projectSlug) => {
      rpcAuth.revokeProjectRoleTokens(projectSlug, 'main')
    },
    serializeMainWake,
    checkOngoingBeforeSleep: herdr.ongoingService
      ? (address) => herdr.ongoingService!.checkIsOngoingFresh(address)
      : undefined,
    checkActiveSubagentsBeforeSleep: herdr.activeSubagentsService
      ? (address) =>
          herdr.activeSubagentsService!.checkHasActiveSubagentsFresh(address)
      : undefined,
    ...options.sleepPolicyOptions,
    onEvent: emit,
  })

  v3 = new ProjectV3Harness({
    store,
    memoryService,
    libraryService,
    getP2PGateway: () => p2pGateway,
    rpcAuth,
    herdr,
    sleepPolicy,
    getOrchestrator: () => orchestrator,
    launchMain,
    spawnThread,
    proposeThreads,
    resolveThread,
    mintAndFlushToken: mintAndFlush,
    getRemoteApiBaseUrl: () => remoteApiBaseUrl,
    isDisposed: input.isDisposed,
    emit,
    reportBackgroundError,
    idGenerator,
    now,
    v3Options: options.v3Options,
  })
  const worktreeGc = new ProjectWorktreeGcService({
    store,
    herdrClient: herdr.client,
    worktreeService: herdr.worktreeService,
    sleepPolicy,
    serializeCleanup: serializeMainWake,
    onRevokeThreadTokens: revokeThreadTokens,
    ...options.worktreeGcOptions,
    now,
    onEvent: emit,
    onError: reportBackgroundError,
  })
  orchestrator = new ProjectOrchestrator({
    store,
    launcher,
    herdrClient: herdr.client,
    transcriptService: herdr.transcriptService,
    approval: herdr.approval,
    sleepPolicy,
    idGenerator,
    now,
    onProposalCreated: ({ projectSlug, proposal }) =>
      v3.handleProposalCreated(projectSlug, proposal),
    onProposedThreadStarted: (info) => v3.handleProposedThreadStarted(info),
    onThreadResolved: ({ projectSlug, thread }) =>
      v3.clearThreadState(projectSlug, thread.id),
    onEvent: emit,
    onError: reportBackgroundError,
  })
  const routines = new ProjectRoutinesService({
    store,
    executor: options.routineExecutor ?? null,
    pollIntervalMs: options.routinePollIntervalMs,
    idGenerator,
    now,
    onRunRecorded: (record) => emit({ type: 'routine_run', record }),
    onNonSilentRun: (project, routine, record) =>
      v3.handleRoutineNonSilentRun(project, routine, record),
    onError: reportBackgroundError,
  })
  p2pGateway = new ProjectP2PGateway({
    store,
    herdrClient: herdr.client,
    sleepPolicy,
    launchMain,
    deliverViaWake: v3.deliverP2PToMain,
    ...options.p2pOptions,
    idGenerator,
    now,
    onEvent: emit,
  })

  const wakeTerminal = createProjectSleepWakeDelegate({
    isDisposed: input.isDisposed,
    store,
    herdr,
    sleepPolicy,
    wakeThread: (slug, threadId) =>
      serializeMainWake(() => sleepPolicy.wakeThread(slug, threadId)),
    onMainTerminalChanged: () => {},
  })
  const ownerLeaseCtrl = createProjectTerminalOwnerLease({
    isDisposed: input.isDisposed,
    runSerializedWithAuthFlush: serializeMainWake,
    store,
    libraryService,
    herdr,
    rpcAuth,
    tokenTracker,
    sleepPolicy,
    mcpSessionProvider,
    getDefaultBypassPermissions: options.getDefaultBypassPermissions,
    getDefaultInjectHostContext: options.getDefaultInjectHostContext,
    launchHome: options.launchOptions?.home,
    idGenerator,
    now,
    wakeTerminal,
    onMainTerminalChanged: (slug) => {
      queueMicrotask(() => {
        void v3.onMainSessionChanged(slug).catch(reportBackgroundError)
      })
    },
    emit,
    reportBackgroundError,
  })

  const attachHerdrLifecycle = (): (() => void) => {
    if (herdr.terminalLifecycle) {
      return herdr.terminalLifecycle.registerOwnerLease(ownerLeaseCtrl.lease)
    }
    herdr.sleepService?.setWakeDelegate?.(wakeTerminal)
    herdr.setProjectTerminalReplacer?.(ownerLeaseCtrl.replacer)
    return () => {
      herdr.sleepService?.setWakeDelegate?.(null)
      herdr.setProjectTerminalReplacer?.(null)
    }
  }

  return {
    store,
    memoryService,
    libraryService,
    rpcAuth,
    launcher,
    handoff,
    sleepPolicy,
    worktreeGc,
    orchestrator,
    v3,
    routines,
    p2pGateway,
    attachHerdrLifecycle,
    prepareReconcileSnapshot: async (snapshot) =>
      sleepPolicy.augmentReconcileSnapshot(
        await ownerLeaseCtrl.prepareReconcileSnapshot(snapshot),
      ),
    clearPendingDetach: ownerLeaseCtrl.clearPendingDetach,
    tokenTracker,
    setRemoteApiBaseUrl: (url) => {
      remoteApiBaseUrl = url?.trim() || null
    },
    getRemoteApiBaseUrl: () => remoteApiBaseUrl,
  }
}

export async function disposeRuntimeSubsystems(
  subsystems: Pick<
    ProjectRuntimeSubsystems,
    | 'routines'
    | 'orchestrator'
    | 'sleepPolicy'
    | 'worktreeGc'
    | 'p2pGateway'
    | 'v3'
  >,
): Promise<void> {
  await subsystems.p2pGateway.dispose()
  await subsystems.routines.dispose()
  await subsystems.orchestrator.dispose()
  await subsystems.v3.dispose()
  subsystems.worktreeGc.dispose()
  subsystems.sleepPolicy.dispose()
}

export async function steerProjectThread(input: {
  store: ProjectStore
  herdr: ProjectRuntimeHerdrHost
  sleepPolicy: ProjectSleepPolicy
  wakeThread: (
    slug: string,
    threadId: string,
  ) => Promise<{
    woken: boolean
    mode?: string
    thread?: { terminalAddress: string }
    terminal?: HerdrTerminal
    reason?: string
  }>
  reopenThread?: (slug: string, threadId: string) => Promise<ProjectThreadRef>
  slug: string
  threadId: string
  text: string
  force?: boolean
  wakeIfSleeping?: boolean
}) {
  const project = await input.store.getProject(input.slug)
  if (!project) throw new Error(`Project "${input.slug}" does not exist.`)
  if (project.archived) {
    throw new Error(
      `Project "${project.slug}" is archived. Unarchive it before steering threads.`,
    )
  }
  const thread = (await input.store.listThreads(project.slug)).find(
    (t) => t.id === input.threadId,
  )
  if (!thread) {
    throw new Error(
      `Thread "${input.threadId}" does not exist in project "${project.slug}".`,
    )
  }
  if (!input.herdr.client.send) {
    throw new Error('Cannot steer thread: herdrClient.send is unavailable.')
  }

  let targetAddress = thread.terminalAddress
  let targetTerminal: HerdrTerminal | undefined
  let wokeThread = false
  if (
    thread.status === 'done' &&
    input.wakeIfSleeping !== false &&
    input.reopenThread
  ) {
    const reopened = await input.reopenThread(project.slug, thread.id)
    targetAddress = reopened.terminalAddress
    wokeThread = true
  } else {
    const snap = input.herdr.client.getSnapshot()
    const liveTerm = snap.terminals.find((t) => t.address === targetAddress)
    const needsWake =
      Boolean(snap.sleeping?.[targetAddress]) || liveTerm?.state !== 'live'
    if (needsWake && input.wakeIfSleeping !== false) {
      const woken = await input.wakeThread(project.slug, thread.id)
      if (!woken.woken || !woken.thread) {
        throw new Error(
          `Cannot steer thread "${thread.id}": failed to wake terminal (${woken.reason ?? 'unknown'}).`,
        )
      }
      targetAddress = woken.thread.terminalAddress
      targetTerminal = woken.terminal
      wokeThread = woken.mode !== 'already_live'
    } else {
      targetTerminal = liveTerm
    }
  }

  const assertNotBlocked = () => {
    const activeTerm = input.herdr.client
      .getSnapshot()
      .terminals.find((t) => t.address === targetAddress)
    if (input.force !== true && activeTerm?.status?.state === 'blocked') {
      throw new Error(
        `Cannot steer thread "${thread.id}": terminal "${targetAddress}" is blocked waiting for human approval.`,
      )
    }
  }
  assertNotBlocked()

  const outcome = await deliverViaProjectHerdrHost(input.herdr, {
    address: targetAddress,
    text: input.text,
    opts: input.force !== undefined ? { force: input.force } : undefined,
    hardenedOptions: targetTerminal ? { terminal: targetTerminal } : undefined,
    beforeAttempt: () => {
      assertNotBlocked()
      return { ok: true, address: targetAddress }
    },
    touchActivity: false,
  })
  if (!outcome.ok) throw outcome.error
  input.sleepPolicy.touchActivity(targetAddress)
  return {
    projectSlug: project.slug,
    threadId: thread.id,
    terminalAddress: targetAddress,
    sent: true as const,
    wokeThread,
  }
}

export async function executeRuntimeReconcilePass(ctx: {
  snapshot: HerdrSnapshot
  prepareReconcileSnapshot?: (snapshot: HerdrSnapshot) => Promise<HerdrSnapshot>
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
  onFreshReconcileWakes?: (
    events: readonly ReconcileWakeEvent[],
  ) => Promise<void>
  emit: (event: ProjectRuntimeEvent) => void
  reportBackgroundError: (cause: unknown) => void
}): Promise<ReconcileResult | null> {
  if (ctx.isDisposed()) return null
  const snapshot = ctx.prepareReconcileSnapshot
    ? await ctx.prepareReconcileSnapshot(ctx.snapshot)
    : ctx.snapshot
  if (ctx.isDisposed()) return null
  const resolveActiveBinding = ctx.herdr.transcriptService?.resolveActiveBinding
    ? (addr: string) => ctx.herdr.transcriptService!.resolveActiveBinding!(addr)
    : undefined
  const result = await reconcileProjects(ctx.store, snapshot, {
    now: ctx.now,
    resolveActiveBinding,
    resolveSessionIdentity: ctx.resolveSessionIdentity ?? undefined,
    labelTerminal: (addr, labels) => ctx.herdr.client.label(addr, labels),
    persistedSessionLabels: ctx.persistedSessionLabels,
    isThreadTurnStalled: ctx.isThreadTurnStalled,
    ...ctx.options,
  })
  if (ctx.isDisposed()) return result
  ctx.onReconciled(result)
  ctx.emit({ type: 'reconciled', result })

  const waitingHumanFailureWakes = await collectWaitingHumanFailureWakes({
    result,
    snapshot,
    store: ctx.store,
    activeWakeKeyByThread: ctx.activeWakeKeyByThread,
    now: ctx.now(),
  })
  const freshWakes = filterFreshReconcileWakes(
    result,
    snapshot,
    ctx.activeWakeKeyByThread,
    waitingHumanFailureWakes,
  )
  await reconcileRpcTokensAfterPass({
    snapshot,
    result,
    options: ctx.options,
    store: ctx.store,
    rpcAuth: ctx.rpcAuth,
    reportBackgroundError: ctx.reportBackgroundError,
  })
  if (freshWakes.length > 0) {
    ctx.emit({ type: 'wake_events', events: freshWakes })
    await ctx
      .onFreshReconcileWakes?.(freshWakes)
      .catch((cause) => ctx.reportBackgroundError(cause))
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

export type DeactivateProjectCleanupOptions = {
  mode: 'archive' | 'delete'
  capturedProject?: ProjectRecord | null
  capturedThreads?: readonly ProjectThreadRef[]
}

/**
 * Stops or sleeps all live terminals owned by `slug` (Main, Workers, and any
 * snapshot terminal labeled for `slug`) when archiving or deleting a project.
 */
async function stopOwnedProjectTerminals(input: {
  slug: string
  mode: 'archive' | 'delete'
  herdr: ProjectRuntimeHerdrHost
  sleepPolicy: ProjectSleepPolicy
  capturedProject?: ProjectRecord | null
  capturedThreads?: readonly ProjectThreadRef[]
  reportBackgroundError: (cause: unknown) => void
}): Promise<Set<string>> {
  const { slug, mode, herdr, sleepPolicy, reportBackgroundError } = input
  const threads = input.capturedThreads ?? []
  const addresses = new Set<string>()
  if (input.capturedProject?.mainTerminalAddress) {
    addresses.add(input.capturedProject.mainTerminalAddress)
  }
  for (const thread of threads) {
    if (thread.terminalAddress) addresses.add(thread.terminalAddress)
  }
  for (const term of herdr.client.getSnapshot().terminals) {
    if (term.labels[PROJECT_LABEL_KEY]?.trim() === slug) {
      addresses.add(term.address)
    }
  }
  const stoppedAddresses = new Set<string>()

  for (const addr of addresses) {
    const snap = herdr.client.getSnapshot()
    if (
      mode === 'archive' &&
      (sleepPolicy.isTerminalSleeping(addr) || snap.sleeping?.[addr])
    ) {
      stoppedAddresses.add(addr)
      continue
    }
    const term = snap.terminals.find((t) => t.address === addr)
    let stopped = term?.state !== 'live'
    if (term?.state === 'live') {
      if (herdr.client.kill) {
        try {
          await herdr.client.kill(addr)
          stopped = true
        } catch (cause) {
          if (isTerminalNotFoundError(cause)) stopped = true
          else reportBackgroundError(cause)
        }
      } else if (mode === 'archive' && term.machine === null) {
        stopped = await sleepPolicy.sleepTerminalIfPossible(addr)
      }
    }
    if (stopped) {
      stoppedAddresses.add(addr)
      if (mode === 'delete') {
        if (term && herdr.client.rm) {
          await herdr.client.rm(addr).catch(() => {})
        }
        sleepPolicy.forgetSleepingTerminal(addr)
      }
    }
  }
  return stoppedAddresses
}

export async function cleanupDeactivatedProjectRuntime(input: {
  slug: string
  opts: DeactivateProjectCleanupOptions
  v3: ProjectV3Harness
  orchestrator: ProjectOrchestrator
  herdr: ProjectRuntimeHerdrHost
  sleepPolicy: ProjectSleepPolicy
  rpcAuth: ProjectRpcAuthService
  p2pGateway: ProjectP2PGateway
  reportBackgroundError: (cause: unknown) => void
}): Promise<Set<string>> {
  await input.v3.clearProjectState(input.slug)
  input.orchestrator.clearProject(input.slug)
  const stoppedAddresses = await stopOwnedProjectTerminals({
    slug: input.slug,
    mode: input.opts.mode,
    herdr: input.herdr,
    sleepPolicy: input.sleepPolicy,
    capturedProject: input.opts.capturedProject,
    capturedThreads: input.opts.capturedThreads,
    reportBackgroundError: input.reportBackgroundError,
  })
  input.rpcAuth.revokeProjectTokens(input.slug)
  await input.rpcAuth.flush()
  await input.p2pGateway.onProjectP2PDisabled(input.slug)
  return stoppedAddresses
}

export async function sweepIdleProjectThreads(input: {
  sleepPolicy: ProjectSleepPolicy
  rpcAuth: ProjectRpcAuthService
  reportBackgroundError: (cause: unknown) => void
}) {
  const result = await input.sleepPolicy.sweepIdleThreads()
  if (result.slept.length > 0) {
    await input.rpcAuth
      .flush()
      .catch((cause) => input.reportBackgroundError(cause))
  }
  return result
}

export async function executeDeleteProject(input: {
  store: ProjectStore
  worktreeGc: ProjectWorktreeGcService
  cleanupDeactivatedProject: (
    slug: string,
    opts: DeactivateProjectCleanupOptions,
  ) => Promise<Set<string>>
  emit: (event: ProjectRuntimeEvent) => void
  slug: string
  cleanupWorktrees?: boolean
}) {
  const capturedProject = await input.store.getProject(input.slug)
  const capturedThreads = capturedProject
    ? await input.store.listThreads(capturedProject.slug).catch(() => [])
    : []
  const deleted = await input.store.deleteProject(input.slug)
  if (!deleted) return { deleted: false }
  const stoppedAddresses = await input.cleanupDeactivatedProject(input.slug, {
    mode: 'delete',
    capturedProject,
    capturedThreads,
  })
  input.emit({ type: 'project_deleted', slug: input.slug })
  const cleanup =
    capturedProject && input.cleanupWorktrees === true
      ? await input.worktreeGc.cleanupCapturedProjectWorktreesOnDelete(
          capturedProject,
          capturedThreads,
          { preStoppedAddresses: stoppedAddresses, skipTerminalStop: true },
        )
      : undefined
  return { deleted: true, ...(cleanup ?? {}) }
}
