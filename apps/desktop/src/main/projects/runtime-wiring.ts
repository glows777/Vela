/**
 * Subsystem composition factory and passive Todo projection tracker extracted
 * from `ProjectRuntime` so `runtime.ts` stays concise (< 550 lines).
 */

import type { Message } from '../../shared/bridge-messages.ts'
import { normalizeUserTurnDisplay } from '../../shared/display-projection/plain-preview.ts'
import type { HerdrSnapshot, HerdrTranscriptState } from '../../shared/herdr.ts'
import {
  PROJECT_LABEL_KEY,
  PROJECT_ROLE_LABEL_KEY,
  type ProjectThreadRef,
  type ProjectThreadTodoSummary,
} from '../../shared/projects.ts'
import { ProjectHandoffService } from './handoff.ts'
import {
  type LaunchMainResult,
  ProjectLauncher,
  type ProjectRemoteApiProvider,
} from './launcher.ts'
import { ProjectLibraryService } from './library-service.ts'
import { ProjectMemoryService } from './memory-service.ts'
import { ProjectNotificationCoalescer } from './notifications.ts'
import { ProjectOrchestrator } from './orchestrator.ts'
import { ProjectP2PGateway } from './p2p-gateway.ts'
import { ProjectPendingMainUpdatesTracker } from './pending-updates.ts'
import {
  type ProjectSessionIdentityResolver,
  type ReconcileProjectsOptions,
  type ReconcileResult,
  reconcileProjects,
} from './reconciler.ts'
import { ProjectRoutinesService } from './routines-service.ts'
import { ProjectRpcAuthService } from './rpc-auth.ts'
import { reconcileRpcTokensAfterPass } from './rpc-auth-reconcile.ts'
import {
  collectWaitingHumanFailureWakes,
  filterFreshReconcileWakes,
  type ProjectRuntimeEvent,
  type ProjectRuntimeHerdrHost,
  type ProjectRuntimeOptions,
  type ProjectTodoSource,
  todoSummariesEqual,
} from './runtime-helpers.ts'
import { isTerminalNotFoundError, sendWithSettlingRetry } from './send-retry.ts'
import { ProjectSleepPolicy } from './sleep-policy.ts'
import { ProjectStore } from './store.ts'
import {
  projectThreadTodoSummary,
  projectTranscriptTodoSummary,
} from './todo-projector.ts'
import { ProjectWakeRouter } from './wake-router.ts'
import { ProjectWorktreeGcService } from './worktree-gc.ts'

export type ProjectRuntimeSubsystems = {
  store: ProjectStore
  memoryService: ProjectMemoryService
  libraryService: ProjectLibraryService
  rpcAuth: ProjectRpcAuthService
  launcher: ProjectLauncher
  notifications: ProjectNotificationCoalescer
  pendingUpdates: ProjectPendingMainUpdatesTracker
  handoff: ProjectHandoffService
  sleepPolicy: ProjectSleepPolicy
  worktreeGc: ProjectWorktreeGcService
  orchestrator: ProjectOrchestrator
  wakeRouter: ProjectWakeRouter
  routines: ProjectRoutinesService
  p2pGateway: ProjectP2PGateway
  setRemoteApiProvider: (provider: ProjectRemoteApiProvider | null) => void
  setRemoteApiBaseUrl: (url: string | null) => void
  getRemoteApiBaseUrl: () => string | null
}

export function createProjectRuntimeSubsystems(input: {
  options: ProjectRuntimeOptions
  now: () => number
  persistedSessionLabels: Set<string>
  launchMain: (slug: string) => Promise<LaunchMainResult>
  serializeMainWake: <T>(fn: () => Promise<T>) => Promise<T>
  emit: (event: ProjectRuntimeEvent) => void
  reportBackgroundError: (cause: unknown) => void
}): ProjectRuntimeSubsystems {
  const {
    options,
    now,
    persistedSessionLabels,
    launchMain,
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

  let customRemoteApiProvider: ProjectRemoteApiProvider | null =
    options.remoteApiProvider ?? null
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
    return minted.token
  }

  const effectiveRemoteApiProvider: ProjectRemoteApiProvider = async (ctx) => {
    if (customRemoteApiProvider) {
      const custom = await customRemoteApiProvider(ctx)
      if (custom === null) return null
      if (custom.token?.trim()) return custom
      return { ...custom, token: await mintAndFlush(ctx) }
    }
    return {
      ...(remoteApiBaseUrl ? { apiUrl: remoteApiBaseUrl } : {}),
      token: await mintAndFlush(ctx),
    }
  }

  const resolveActiveBinding = herdr.transcriptService?.resolveActiveBinding
    ? (addr: string) => herdr.transcriptService!.resolveActiveBinding!(addr)
    : null

  const launcher = new ProjectLauncher({
    store,
    libraryService,
    worktreeService: herdr.worktreeService,
    herdrClient: herdr.client,
    launchOptions: options.launchOptions,
    getDefaultBypassPermissions: options.getDefaultBypassPermissions,
    remoteApiProvider: effectiveRemoteApiProvider,
    onLaunchRolledBack: ({ projectSlug, threadId }) => {
      rpcAuth.revokeThreadTokens(projectSlug, threadId)
    },
    resolveActiveBinding,
    resolveSessionIdentity: options.resolveSessionIdentity ?? null,
    persistedSessionLabels,
    idGenerator: options.idGenerator,
    now,
  })

  const notifications = new ProjectNotificationCoalescer({
    coalesceWindowMs: options.notificationOptions?.coalesceWindowMs,
    idGenerator: options.idGenerator,
    now,
    onEmit: (notification) =>
      emit({ type: 'project_notification', notification }),
  })

  const pendingUpdates = new ProjectPendingMainUpdatesTracker({
    onChanged: (projectSlug, updates) =>
      emit({ type: 'pending_main_updates_changed', projectSlug, updates }),
  })

  const handoff = new ProjectHandoffService({
    store,
    launcher,
    herdrClient: herdr.client,
    onMainRolledBack: ({ projectSlug, threadId }) => {
      rpcAuth.revokeThreadTokens(projectSlug, threadId)
    },
    resolveActiveBinding,
    resolveSessionIdentity: options.resolveSessionIdentity ?? null,
    persistedSessionLabels,
    idGenerator: options.idGenerator,
    now,
  })

  const sleepPolicy = new ProjectSleepPolicy({
    store,
    herdrClient: herdr.client,
    worktreeService: herdr.worktreeService,
    sleepService: herdr.sleepService ?? null,
    launchOptions: options.launchOptions,
    getDefaultBypassPermissions: options.getDefaultBypassPermissions,
    remoteApiProvider: effectiveRemoteApiProvider,
    onRevokeThreadTokens: (projectSlug, threadId) => {
      rpcAuth.revokeThreadTokens(projectSlug, threadId)
    },
    onRevokeMainTokens: (projectSlug) => {
      rpcAuth.revokeProjectRoleTokens(projectSlug, 'main')
    },
    serializeMainWake,
    resolveActiveBinding,
    resolveSessionIdentity: options.resolveSessionIdentity ?? null,
    persistedSessionLabels,
    checkOngoingBeforeSleep: herdr.ongoingService
      ? (address) => herdr.ongoingService!.checkIsOngoingFresh(address)
      : undefined,
    checkActiveSubagentsBeforeSleep: herdr.activeSubagentsService
      ? (address) =>
          herdr.activeSubagentsService!.checkHasActiveSubagentsFresh(address)
      : undefined,
    now,
    ...options.sleepPolicyOptions,
    onEvent: (event) => emit(event),
  })

  let wakeRouter!: ProjectWakeRouter

  const worktreeGc = new ProjectWorktreeGcService({
    store,
    herdrClient: herdr.client,
    worktreeService: herdr.worktreeService,
    sleepPolicy,
    serializeCleanup: serializeMainWake,
    onRevokeThreadTokens: (projectSlug, threadId) => {
      rpcAuth.revokeThreadTokens(projectSlug, threadId)
    },
    ...options.worktreeGcOptions,
    now,
    onEvent: (event) => emit(event),
    onError: reportBackgroundError,
  })
  const orchestrator = new ProjectOrchestrator({
    store,
    launcher,
    handoff,
    herdrClient: herdr.client,
    transcriptService: herdr.transcriptService,
    approval: herdr.approval,
    sleepPolicy,
    wakeBatchWindowMs: options.wakeBatchWindowMs,
    wakeExcerptMaxChars: options.wakeExcerptMaxChars,
    idGenerator: options.idGenerator,
    now,
    onThreadResolved: (info) => wakeRouter.handleThreadResolved(info),
    onEvent: (event) => emit(event),
    onError: reportBackgroundError,
  })

  wakeRouter = new ProjectWakeRouter({
    store,
    notifications,
    pendingUpdates,
    wakeBatcher: orchestrator,
    herdrClient: herdr.client,
    transcriptService: herdr.transcriptService,
    now,
  })

  const routines = new ProjectRoutinesService({
    store,
    executor: options.routineExecutor ?? null,
    pollIntervalMs: options.routinePollIntervalMs,
    idGenerator: options.idGenerator,
    now,
    onRunRecorded: (record) => {
      wakeRouter.onRoutineRunRecorded(record)
      emit({ type: 'routine_run', record })
    },
    onNonSilentRun: (project, routine, record) =>
      wakeRouter.handleRoutineNonSilentRun(project, routine, record),
    onError: reportBackgroundError,
  })

  const p2pGateway = new ProjectP2PGateway({
    store,
    herdrClient: herdr.client,
    sleepPolicy,
    launchMain,
    ...options.p2pOptions,
    idGenerator: options.idGenerator,
    now,
    onEvent: (event) => emit(event),
  })

  return {
    store,
    memoryService,
    libraryService,
    rpcAuth,
    launcher,
    notifications,
    pendingUpdates,
    handoff,
    sleepPolicy,
    worktreeGc,
    orchestrator,
    wakeRouter,
    routines,
    p2pGateway,
    setRemoteApiProvider: (provider) => {
      customRemoteApiProvider = provider
    },
    setRemoteApiBaseUrl: (url) => {
      remoteApiBaseUrl = url?.trim() || null
    },
    getRemoteApiBaseUrl: () => remoteApiBaseUrl,
  }
}

export class ProjectTodoTracker {
  private readonly store: ProjectStore
  private readonly herdr: ProjectRuntimeHerdrHost
  private readonly emit: (event: ProjectRuntimeEvent) => void
  private readonly todoByAddress = new Map<
    string,
    ProjectThreadTodoSummary | null
  >()

  constructor(deps: {
    store: ProjectStore
    herdr: ProjectRuntimeHerdrHost
    emit: (event: ProjectRuntimeEvent) => void
  }) {
    this.store = deps.store
    this.herdr = deps.herdr
    this.emit = deps.emit
  }

  project(source: ProjectTodoSource): ProjectThreadTodoSummary | null {
    if (!source) return null
    if (Array.isArray(source)) return projectThreadTodoSummary(source)
    return projectTranscriptTodoSummary(
      source as Pick<HerdrTranscriptState<Message>, 'messages'>,
    )
  }

  async getForThread(
    slug: string,
    threadId: string,
    options?: { fresh?: boolean },
  ): Promise<ProjectThreadTodoSummary | null> {
    const thread = (await this.store.listThreads(slug)).find(
      (t) => t.id === threadId,
    )
    if (!thread) {
      throw new Error(
        `Thread "${threadId}" does not exist in project "${slug}".`,
      )
    }
    if (!options?.fresh && this.todoByAddress.has(thread.terminalAddress)) {
      return this.todoByAddress.get(thread.terminalAddress) ?? null
    }
    if (!this.herdr.transcriptService) return null
    const transcript = await this.herdr.transcriptService.getTranscript(
      thread.terminalAddress,
      false,
      options?.fresh ?? false,
    )
    const summary = projectTranscriptTodoSummary(transcript)
    this.todoByAddress.set(thread.terminalAddress, summary)
    return summary
  }

  handleTranscriptUpdate(state: HerdrTranscriptState<Message>): void {
    const terminal = this.herdr.client
      .getSnapshot()
      .terminals.find((t) => t.address === state.terminal)
    const slug = terminal?.labels[PROJECT_LABEL_KEY]?.trim()
    if (!slug) return
    if (terminal?.labels[PROJECT_ROLE_LABEL_KEY]?.trim() === 'main') return
    const threadId = terminal?.labels['vela.thread']?.trim()
    if (!threadId) return

    const nextTodo = projectTranscriptTodoSummary(state)
    const prevTodo = this.todoByAddress.get(state.terminal)
    if (
      this.todoByAddress.has(state.terminal) &&
      todoSummariesEqual(prevTodo, nextTodo)
    ) {
      return
    }
    this.todoByAddress.set(state.terminal, nextTodo)
    this.emit({
      type: 'thread_todo_updated',
      projectSlug: slug,
      threadId,
      terminalAddress: state.terminal,
      todo: nextTodo,
    })
  }

  clear(): void {
    this.todoByAddress.clear()
  }
}

export async function disposeRuntimeSubsystems(
  subsystems: Pick<
    ProjectRuntimeSubsystems,
    | 'routines'
    | 'orchestrator'
    | 'sleepPolicy'
    | 'worktreeGc'
    | 'notifications'
    | 'p2pGateway'
    | 'wakeRouter'
    | 'pendingUpdates'
  >,
): Promise<void> {
  await subsystems.p2pGateway.dispose()
  await subsystems.routines.dispose()
  await subsystems.orchestrator.dispose()
  subsystems.worktreeGc.dispose()
  subsystems.sleepPolicy.dispose()
  subsystems.notifications.dispose()
  subsystems.wakeRouter.dispose()
  subsystems.pendingUpdates.dispose()
}

export async function executeDeleteProject(input: {
  store: ProjectStore
  worktreeGc: ProjectWorktreeGcService
  cleanupDeactivatedProject: (slug: string) => Promise<void>
  emit: (event: ProjectRuntimeEvent) => void
  slug: string
  cleanupWorktrees?: boolean
}) {
  const capturedProject =
    input.cleanupWorktrees === true
      ? await input.store.getProject(input.slug)
      : null
  const capturedThreads =
    capturedProject && input.cleanupWorktrees === true
      ? await input.store.listThreads(capturedProject.slug).catch(() => [])
      : []
  const deleted = await input.store.deleteProject(input.slug)
  if (!deleted) return { deleted: false }
  await input.cleanupDeactivatedProject(input.slug)
  input.emit({ type: 'project_deleted', slug: input.slug })
  const cleanup =
    capturedProject && input.cleanupWorktrees === true
      ? await input.worktreeGc.cleanupCapturedProjectWorktreesOnDelete(
          capturedProject,
          capturedThreads,
        )
      : undefined
  return { deleted: true, ...(cleanup ?? {}) }
}

export async function readProjectThreadView(input: {
  store: ProjectStore
  herdr: ProjectRuntimeHerdrHost
  todoTracker: ProjectTodoTracker
  slug: string
  threadId: string
  limit?: number
  includeScreen?: boolean
  fresh?: boolean
}) {
  const threads = await input.store.listThreads(input.slug)
  const thread = threads.find((t) => t.id === input.threadId)
  if (!thread) {
    throw new Error(
      `Thread "${input.threadId}" does not exist in project "${input.slug}".`,
    )
  }
  const snap = input.herdr.client.getSnapshot()
  const terminal =
    snap.terminals.find((t) => t.address === thread.terminalAddress) ??
    (await input.herdr.client.get(thread.terminalAddress).catch(() => null))

  const limit = Math.min(200, Math.max(1, input.limit ?? 20))
  let messages: Message[] = []
  let todo: ProjectThreadTodoSummary | null = null
  if (input.herdr.transcriptService) {
    const transcript = await input.herdr.transcriptService
      .getTranscript(thread.terminalAddress, false, input.fresh ?? false)
      .catch(() => null)
    if (transcript) {
      messages = transcript.messages
        .slice(-limit)
        .map((m) =>
          m.role === 'user'
            ? { ...m, text: normalizeUserTurnDisplay(m.text).displayText }
            : m,
        )
      todo = input.todoTracker.project(transcript)
    }
  }

  let screen: string | null = null
  if (
    (input.includeScreen || messages.length === 0) &&
    terminal?.state === 'live' &&
    input.herdr.client.readScreen
  ) {
    const read = await input.herdr.client
      .readScreen(thread.terminalAddress)
      .catch(() => null)
    screen = read?.text ?? null
  }

  return {
    projectSlug: input.slug,
    thread,
    terminal: terminal
      ? {
          address: terminal.address,
          state: terminal.state,
          status: terminal.status,
          turn: terminal.turn,
          exitCode: terminal.exit_code,
          signal: terminal.signal,
        }
      : null,
    todo,
    messages,
    ...(screen !== null ? { screen } : {}),
  }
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
    reason?: string
  }>
  runSerialized?: <T>(fn: () => Promise<T>) => Promise<T>
  reopenThread?: (slug: string, threadId: string) => Promise<ProjectThreadRef>
  slug: string
  threadId: string
  text: string
  force?: boolean
  wakeIfSleeping?: boolean
  notifyMain?: boolean
  now?: () => number
  onNotifyMainDisarmed?: (proposalId: string | undefined) => Promise<void>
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
      wokeThread = woken.mode !== 'already_live'
    }
  }

  const withSerialize = <T>(fn: () => Promise<T>): Promise<T> =>
    input.runSerialized ? input.runSerialized(fn) : fn()

  type ArmedMutation = {
    hadField: boolean
    previousNotifyMain: boolean | undefined
    wasArmed: boolean
    proposalId: string | undefined
  }

  let armedMutation: ArmedMutation | null = null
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

  if (input.notifyMain !== undefined) {
    armedMutation = await withSerialize(async () => {
      assertNotBlocked()
      const timestamp = (input.now ?? Date.now)()
      return await input.store.mutateThreads(project.slug, (existing) => {
        const idx = existing.findIndex((t) => t.id === thread.id)
        if (idx < 0) return { result: null }
        const cur = existing[idx]!
        const next = [...existing]
        next[idx] = {
          ...cur,
          notifyMainOnComplete: input.notifyMain,
          updatedAt: Math.max(timestamp, cur.updatedAt + 1),
        }
        return {
          next,
          result: {
            hadField: Object.hasOwn(cur, 'notifyMainOnComplete'),
            previousNotifyMain: cur.notifyMainOnComplete,
            wasArmed: cur.notifyMainOnComplete === true,
            proposalId: cur.proposalId,
          },
        }
      })
    })
  } else {
    assertNotBlocked()
  }

  const rollbackNotifyMain = async () => {
    if (!armedMutation) return
    const saved = armedMutation
    await withSerialize(async () => {
      const timestamp = (input.now ?? Date.now)()
      await input.store.mutateThreads(project.slug, (existing) => {
        const idx = existing.findIndex((t) => t.id === thread.id)
        if (idx < 0) return { result: undefined }
        const cur = existing[idx]!
        if (cur.notifyMainOnComplete !== input.notifyMain) {
          return { result: undefined }
        }
        const restored = { ...cur }
        if (saved.hadField) {
          restored.notifyMainOnComplete = saved.previousNotifyMain
        } else {
          delete restored.notifyMainOnComplete
        }
        restored.updatedAt = Math.max(timestamp, cur.updatedAt + 1)
        const next = [...existing]
        next[idx] = restored
        return { next, result: undefined }
      })
    }).catch(() => {})
  }

  let outcome: Awaited<ReturnType<typeof sendWithSettlingRetry>>
  try {
    outcome = await sendWithSettlingRetry({
      send: (addr, text, opts) => input.herdr.client.send!(addr, text, opts),
      address: targetAddress,
      text: input.text,
      opts: input.force !== undefined ? { force: input.force } : undefined,
      beforeAttempt: () => {
        assertNotBlocked()
        return { ok: true, address: targetAddress }
      },
    })
  } catch (error) {
    await rollbackNotifyMain()
    throw error
  }
  if (!outcome.ok) {
    await rollbackNotifyMain()
    throw outcome.error
  }
  if (input.notifyMain === false && armedMutation?.wasArmed) {
    await input.onNotifyMainDisarmed?.(armedMutation.proposalId)
  }
  input.sleepPolicy.touchActivity(targetAddress)
  return {
    projectSlug: project.slug,
    threadId: thread.id,
    terminalAddress: targetAddress,
    sent: true as const,
    wokeThread,
  }
}

export async function killProjectThread(input: {
  store: ProjectStore
  herdr: ProjectRuntimeHerdrHost
  rpcAuth: ProjectRpcAuthService
  slug: string
  threadId: string
}): Promise<boolean> {
  const thread = (await input.store.listThreads(input.slug)).find(
    (t) => t.id === input.threadId,
  )
  if (!thread) return false
  if (input.herdr.client.kill) {
    try {
      await input.herdr.client.kill(thread.terminalAddress)
    } catch (cause) {
      if (!isTerminalNotFoundError(cause)) throw cause
    }
  }
  input.rpcAuth.revokeThreadTokens(input.slug, input.threadId)
  await input.rpcAuth.flush()
  return true
}

export async function executeRuntimeReconcilePass(ctx: {
  snapshot: HerdrSnapshot
  options?: ReconcileProjectsOptions
  throwOnProjectErrors: boolean
  isDisposed: () => boolean
  store: ProjectStore
  herdr: ProjectRuntimeHerdrHost
  handoff: ProjectHandoffService
  wakeRouter: ProjectWakeRouter
  rpcAuth: ProjectRpcAuthService
  now: () => number
  resolveSessionIdentity: ProjectSessionIdentityResolver | null
  persistedSessionLabels: Set<string>
  activeWakeKeyByThread: Map<string, string>
  onReconciled: (result: ReconcileResult) => void
  emit: (event: ProjectRuntimeEvent) => void
  reportBackgroundError: (cause: unknown) => void
}): Promise<ReconcileResult | null> {
  if (ctx.isDisposed()) return null
  const resolveActiveBinding = ctx.herdr.transcriptService?.resolveActiveBinding
    ? (addr: string) => ctx.herdr.transcriptService!.resolveActiveBinding!(addr)
    : undefined
  const result = await reconcileProjects(ctx.store, ctx.snapshot, {
    now: ctx.now,
    resolveActiveBinding,
    resolveSessionIdentity: ctx.resolveSessionIdentity ?? undefined,
    labelTerminal: (addr, labels) => ctx.herdr.client.label(addr, labels),
    persistedSessionLabels: ctx.persistedSessionLabels,
    ...ctx.options,
  })
  if (ctx.isDisposed()) return result
  for (const diff of result.projects) {
    ctx.wakeRouter.rememberMainTerminal(
      diff.projectSlug,
      diff.mainTerminalAddress,
    )
  }
  ctx.onReconciled(result)
  ctx.emit({ type: 'reconciled', result })

  const waitingHumanFailureWakes = await collectWaitingHumanFailureWakes({
    result,
    snapshot: ctx.snapshot,
    store: ctx.store,
    activeWakeKeyByThread: ctx.activeWakeKeyByThread,
    now: ctx.now(),
  })
  const { changedSlugs, freshWakes } = filterFreshReconcileWakes(
    result,
    ctx.snapshot,
    ctx.activeWakeKeyByThread,
    waitingHumanFailureWakes,
  )
  await reconcileRpcTokensAfterPass({
    snapshot: ctx.snapshot,
    result,
    options: ctx.options,
    store: ctx.store,
    rpcAuth: ctx.rpcAuth,
    reportBackgroundError: ctx.reportBackgroundError,
  })
  for (const slug of changedSlugs) {
    await ctx.handoff.syncActiveWork(slug).catch(() => {})
  }
  if (freshWakes.length > 0) {
    ctx.emit({ type: 'wake_events', events: freshWakes })
    await ctx.wakeRouter.handleReconcileWakeEvents(freshWakes, ctx.snapshot)
  }
  if (ctx.options?.catchUpAttention === true) {
    await ctx.wakeRouter.catchUpProposalBarriers(
      result.projects.map((p) => p.projectSlug),
      ctx.snapshot,
    )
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
