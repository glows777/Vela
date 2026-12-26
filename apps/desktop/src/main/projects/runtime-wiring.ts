/**
 * Subsystem composition factory and passive Todo projection tracker extracted
 * from `ProjectRuntime` so `runtime.ts` stays concise (< 550 lines).
 */

import type { Message } from '../../shared/bridge-messages.ts'
import type { HerdrSnapshot, HerdrTranscriptState } from '../../shared/herdr.ts'
import {
  PROJECT_LABEL_KEY,
  PROJECT_ROLE_LABEL_KEY,
  type ProjectThreadTodoSummary,
} from '../../shared/projects.ts'
import { ProjectHandoffService } from './handoff.ts'
import { ProjectLauncher } from './launcher.ts'
import { ProjectLibraryService } from './library-service.ts'
import { ProjectMemoryService } from './memory-service.ts'
import { ProjectNotificationCoalescer } from './notifications.ts'
import { ProjectOrchestrator } from './orchestrator.ts'
import {
  type ProjectSessionIdentityResolver,
  type ReconcileProjectsOptions,
  type ReconcileResult,
  reconcileProjects,
} from './reconciler.ts'
import { ProjectRoutinesService } from './routines-service.ts'
import {
  filterFreshReconcileWakes,
  type ProjectRuntimeEvent,
  type ProjectRuntimeHerdrHost,
  type ProjectRuntimeOptions,
  type ProjectTodoSource,
  todoSummariesEqual,
} from './runtime-helpers.ts'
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
  launcher: ProjectLauncher
  notifications: ProjectNotificationCoalescer
  handoff: ProjectHandoffService
  sleepPolicy: ProjectSleepPolicy
  orchestrator: ProjectOrchestrator
  routines: ProjectRoutinesService
}

export function createProjectRuntimeSubsystems(input: {
  options: ProjectRuntimeOptions
  now: () => number
  persistedSessionLabels: Set<string>
  emit: (event: ProjectRuntimeEvent) => void
  reportBackgroundError: (cause: unknown) => void
}): ProjectRuntimeSubsystems {
  const { options, now, persistedSessionLabels, emit, reportBackgroundError } =
    input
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

  const resolveActiveBinding = herdr.transcriptService?.resolveActiveBinding
    ? (addr: string) => herdr.transcriptService!.resolveActiveBinding!(addr)
    : null

  const launcher = new ProjectLauncher({
    store,
    libraryService,
    worktreeService: herdr.worktreeService,
    herdrClient: herdr.client,
    launchOptions: options.launchOptions,
    remoteApiProvider: options.remoteApiProvider ?? null,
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
    memoryService,
    launcher,
    herdrClient: herdr.client,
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
    remoteApiProvider: options.remoteApiProvider ?? null,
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

  return {
    store,
    memoryService,
    libraryService,
    launcher,
    notifications,
    handoff,
    sleepPolicy,
    orchestrator,
    routines,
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
    'routines' | 'orchestrator' | 'sleepPolicy' | 'notifications'
  >,
): Promise<void> {
  await subsystems.routines.dispose()
  await subsystems.orchestrator.dispose()
  subsystems.sleepPolicy.dispose()
  subsystems.notifications.dispose()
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
