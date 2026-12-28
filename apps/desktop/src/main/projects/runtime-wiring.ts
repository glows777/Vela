/**
 * Subsystem composition factory and passive Todo projection tracker extracted
 * from `ProjectRuntime` so `runtime.ts` stays concise (< 550 lines).
 */

import type { Message } from '../../shared/bridge-messages.ts'
import { normalizeUserTurnDisplay } from '../../shared/display-projection/plain-preview.ts'
import type {
  HerdrSnapshot,
  HerdrTranscriptState,
  HerdrWakeTerminalResult,
} from '../../shared/herdr.ts'
import {
  PROJECT_LABEL_KEY,
  PROJECT_ROLE_LABEL_KEY,
  PROJECT_THREAD_LABEL_KEY,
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
import {
  type ProjectSessionIdentityResolver,
  type ReconcileProjectsOptions,
  type ReconcileResult,
  reconcileProjects,
} from './reconciler.ts'
import { ProjectRoutinesService } from './routines-service.ts'
import { ProjectRpcAuthService } from './rpc-auth.ts'
import {
  filterFreshReconcileWakes,
  type ProjectRuntimeEvent,
  type ProjectRuntimeHerdrHost,
  type ProjectRuntimeOptions,
  type ProjectTodoSource,
  todoSummariesEqual,
} from './runtime-helpers.ts'
import { sendWithSettlingRetry } from './send-retry.ts'
import { ProjectSleepPolicy } from './sleep-policy.ts'
import { ProjectStore } from './store.ts'
import {
  projectThreadTodoSummary,
  projectTranscriptTodoSummary,
} from './todo-projector.ts'

export type ProjectRuntimeSubsystems = {
  store: ProjectStore
  memoryService: ProjectMemoryService
  libraryService: ProjectLibraryService
  rpcAuth: ProjectRpcAuthService
  launcher: ProjectLauncher
  notifications: ProjectNotificationCoalescer
  handoff: ProjectHandoffService
  sleepPolicy: ProjectSleepPolicy
  orchestrator: ProjectOrchestrator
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
  emit: (event: ProjectRuntimeEvent) => void
  reportBackgroundError: (cause: unknown) => void
}): ProjectRuntimeSubsystems {
  const {
    options,
    now,
    persistedSessionLabels,
    launchMain,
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

  const effectiveRemoteApiProvider: ProjectRemoteApiProvider = async (ctx) => {
    if (customRemoteApiProvider) {
      const custom = await customRemoteApiProvider(ctx)
      if (custom === null) return null
      if (custom.token?.trim()) return custom
      const minted = rpcAuth.mintToken({
        projectId: ctx.project.id,
        projectSlug: ctx.project.slug,
        threadId: ctx.threadId,
        role: ctx.role,
      })
      await rpcAuth.flush()
      return { ...custom, token: minted.token }
    }
    const minted = rpcAuth.mintToken({
      projectId: ctx.project.id,
      projectSlug: ctx.project.slug,
      threadId: ctx.threadId,
      role: ctx.role,
    })
    await rpcAuth.flush()
    return {
      ...(remoteApiBaseUrl ? { apiUrl: remoteApiBaseUrl } : {}),
      token: minted.token,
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
    remoteApiProvider: effectiveRemoteApiProvider,
    onRevokeThreadTokens: (projectSlug, threadId) => {
      rpcAuth.revokeThreadTokens(projectSlug, threadId)
    },
    onRevokeMainTokens: (projectSlug) => {
      rpcAuth.revokeProjectRoleTokens(projectSlug, 'main')
    },
    resolveActiveBinding,
    resolveSessionIdentity: options.resolveSessionIdentity ?? null,
    persistedSessionLabels,
    now,
    ...options.sleepPolicyOptions,
    onEvent: (event) => emit(event),
  })

  const orchestrator = new ProjectOrchestrator({
    store,
    launcher,
    handoff,
    herdrClient: herdr.client,
    transcriptService: herdr.transcriptService,
    approval: herdr.approval,
    notifications,
    sleepPolicy,
    wakeBatchWindowMs: options.wakeBatchWindowMs,
    wakeExcerptMaxChars: options.wakeExcerptMaxChars,
    idGenerator: options.idGenerator,
    now,
    onEvent: (event) => emit(event),
    onError: reportBackgroundError,
  })

  const routines = new ProjectRoutinesService({
    store,
    executor: options.routineExecutor ?? null,
    pollIntervalMs: options.routinePollIntervalMs,
    idGenerator: options.idGenerator,
    now,
    onRunRecorded: (record) => emit({ type: 'routine_run', record }),
    onNonSilentRun: (project, routine, record) => {
      orchestrator.enqueueRoutineWake({
        projectSlug: project.slug,
        projectId: project.id,
        routineId: routine.id,
        routineName: routine.name,
        status: record.status === 'error' ? 'error' : 'ok',
        output: record.output,
        error: record.error,
        threadId: record.threadId,
        terminalAddress: record.terminalAddress,
        observedAt: record.finishedAt,
      })
    },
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
    handoff,
    sleepPolicy,
    orchestrator,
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
    | 'notifications'
    | 'p2pGateway'
    | 'rpcAuth'
  >,
): Promise<void> {
  await subsystems.p2pGateway.dispose()
  await subsystems.routines.dispose()
  await subsystems.orchestrator.dispose()
  subsystems.sleepPolicy.dispose()
  subsystems.notifications.dispose()
  // Never fail shutdown lock release if a final best-effort flush errors (already reported via onPersistError).
  await subsystems.rpcAuth.close().catch(() => {})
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
}): (address: string) => Promise<HerdrWakeTerminalResult | null> {
  return async (address: string): Promise<HerdrWakeTerminalResult | null> => {
    if (input.isDisposed()) return null
    const projects = await input.store.listProjects({ includeArchived: true })
    for (const project of projects) {
      if (project.mainTerminalAddress === address) {
        if (project.archived) {
          return { woken: false, reason: 'project_archived' }
        }
        const nextAddr = await input.sleepPolicy.ensureMainAwake(project.slug)
        if (!nextAddr) {
          return { woken: false, reason: 'project_main_wake_failed' }
        }
        const terminal =
          input.herdr.client
            .getSnapshot()
            .terminals.find((t) => t.address === nextAddr) ??
          (await input.herdr.client.get(nextAddr).catch(() => null))
        return terminal
          ? { woken: true, terminal }
          : { woken: false, reason: 'project_main_not_found' }
      }
      const threads = await input.store.listThreads(project.slug)
      const matched = threads.find((t) => t.terminalAddress === address)
      if (matched) {
        if (project.archived) {
          return { woken: false, reason: 'project_archived' }
        }
        const woken = await input.wakeThread(project.slug, matched.id)
        return woken.woken
          ? { woken: true, terminal: woken.terminal }
          : { woken: false, reason: woken.reason }
      }
    }
    return null
  }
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
  let wokeThread = false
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

  const refreshedSnap = input.herdr.client.getSnapshot()
  const activeTerm = refreshedSnap.terminals.find(
    (t) => t.address === targetAddress,
  )
  if (input.force !== true && activeTerm?.status?.state === 'blocked') {
    throw new Error(
      `Cannot steer thread "${thread.id}": terminal "${targetAddress}" is blocked waiting for human approval.`,
    )
  }

  const outcome = await sendWithSettlingRetry({
    send: (addr, text, opts) => input.herdr.client.send!(addr, text, opts),
    address: targetAddress,
    text: input.text,
    opts: input.force !== undefined ? { force: input.force } : undefined,
    beforeAttempt: () => {
      if (input.force !== true) {
        const cur = input.herdr.client
          .getSnapshot()
          .terminals.find((t) => t.address === targetAddress)
        if (cur?.status?.state === 'blocked') {
          throw new Error(
            `Cannot steer thread "${thread.id}": terminal "${targetAddress}" is blocked waiting for human approval.`,
          )
        }
      }
      return { ok: true, address: targetAddress }
    },
  })
  if (!outcome.ok) {
    throw outcome.error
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

export async function executeRuntimeReconcilePass(ctx: {
  snapshot: HerdrSnapshot
  options?: ReconcileProjectsOptions
  throwOnProjectErrors: boolean
  isDisposed: () => boolean
  store: ProjectStore
  herdr: ProjectRuntimeHerdrHost
  handoff: ProjectHandoffService
  orchestrator: ProjectOrchestrator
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
  ctx.onReconciled(result)
  ctx.emit({ type: 'reconciled', result })

  const { changedSlugs, freshWakes } = filterFreshReconcileWakes(
    result,
    ctx.snapshot,
    ctx.activeWakeKeyByThread,
  )
  let revokedAny = false
  for (const diff of result.projects) {
    for (const missing of diff.disappearedThreads) {
      if (ctx.rpcAuth.revokeThreadTokens(diff.projectSlug, missing.id) > 0) {
        revokedAny = true
      }
    }
  }
  for (const term of ctx.snapshot.terminals) {
    if (term.state === 'finished' && !ctx.snapshot.sleeping?.[term.address]) {
      const slug = term.labels[PROJECT_LABEL_KEY]?.trim()
      const threadId = term.labels[PROJECT_THREAD_LABEL_KEY]?.trim()
      if (slug && threadId) {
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
      const erroredSlugs = new Set(result.errors.map((e) => e.projectSlug))
      const diffBySlug = new Map(result.projects.map((p) => [p.projectSlug, p]))
      const terminalByAddr = new Map(
        ctx.snapshot.terminals.map((t) => [t.address, t]),
      )
      const threadsBySlug = new Map<string, readonly ProjectThreadRef[]>()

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
        if (!threads) {
          threads = await ctx.store
            .listThreads(claims.projectSlug)
            .catch(() => [])
          threadsBySlug.set(claims.projectSlug, threads)
        }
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
  for (const slug of changedSlugs) {
    await ctx.handoff.syncActiveWork(slug).catch(() => {})
  }
  if (freshWakes.length > 0) {
    ctx.emit({ type: 'wake_events', events: freshWakes })
    ctx.orchestrator.enqueueReconcileWakeEvents(freshWakes)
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
