/**
 * Electron-free Desktop main-process wiring for `ProjectRuntime`.
 *
 * Instantiates `ProjectRuntime` in-process alongside `HerdrRuntime` (sharing
 * `HerdrClient`, `GitWorktreeService`, `HerdrTranscriptService`,
 * `HerdrSleepService`, and `HostServiceRouter`), mounts the `'projects'` domain,
 * starts the `<agentDir>/projects.sock` (`0600`) Unix socket RPC server with
 * PID controller lock, sanitizes live `ProjectsBridgeEvent` updates (redacting
 * all tokens/secrets), and cleanly disposes everything on shutdown.
 */

import {
  DEFAULT_LOCALE,
  type SupportedLocale,
} from '../../shared/i18n/index.ts'
import type {
  NotificationHudEngine,
  NotificationHudState,
} from '../../shared/notification-hud.ts'
import type {
  LibraryNode,
  LibraryTreeResult,
  ProjectNotificationEvent,
  ProjectRecord,
} from '../../shared/projects.ts'
import type { ProjectsBridgeEvent } from '../../shared/projects-bridge.ts'
import { LOCAL_PROJECT_HOST_ID } from '../../shared/remote-hosts.ts'
import {
  getHerdrApproval,
  resolveHerdrApproval,
} from '../herdr/approval-service.ts'
import { readPendingApprovalToolCalls } from '../herdr/approval-subagent-calls.ts'
import type { HerdrRuntime } from '../herdr/runtime.ts'
import {
  defaultHudStateLabel,
  resolveHudEngine,
} from '../notification-hud-model.ts'
import {
  createHostServiceRouter,
  type HostDomainHandle,
  type HostServiceRouter,
} from '../protocol-router/index.ts'
import {
  attachProjectsPastSessionsBridge,
  type ProjectsPastSessionsBridge,
} from './past-sessions-bridge.ts'
import { registerProjectsDomain } from './router-domain.ts'
import { createDesktopRoutineExecutor } from './routine-executor.ts'
import {
  type ProjectRpcSocketServerHandle,
  startProjectsRpcSocketServer,
} from './rpc-server.ts'
import {
  ProjectRuntime,
  type ProjectRuntimeEvent,
  type ProjectRuntimeOptions,
} from './runtime.ts'

export type DesktopProjectsWiringOptions = {
  herdrRuntime: HerdrRuntime
  router?: HostServiceRouter
  agentDir: string
  controllerOwner?: string
  socketPath?: string
  routineTimeoutMs?: number
  isMainWindowFocused?: () => boolean
  runtimeOptions?: Omit<
    ProjectRuntimeOptions,
    'herdr' | 'paths' | 'controllerOwner'
  >
  onError?: (error: Error) => void
}

export type DesktopProjectsWiring = {
  readonly runtime: ProjectRuntime
  readonly router: HostServiceRouter
  getActiveRuntime(): ProjectRuntime | undefined
  getSocketServer(): ProjectRpcSocketServerHandle | null
  getLocalRoots(): string[]
  start(): Promise<void>
  subscribeEvents(listener: (event: ProjectsBridgeEvent) => void): () => void
  dispatchLocalRequest(request: unknown): Promise<unknown>
  dispose(): Promise<void>
}

export type ProjectHudAlertPayload = {
  engine: NotificationHudEngine
  title: string
  nativeTitle: string
  body: string
  subtitle: string
  state: NotificationHudState
  stateLabel: string
  silent: boolean
  dedupeKey: string
  navigation: { projectSlug: string; threadId?: string; hostId?: string }
}

/**
 * Decides whether the Desktop HUD should present a `project_notification`.
 * Suppresses locally while the user is actively viewing that project's channel
 * in a focused Desktop window, without suppressing runtime emission so Mobile
 * Bridge iOS alerts still fire.
 */
export function shouldPresentProjectHudAlert(input: {
  notification: ProjectNotificationEvent
  notificationsDisabled: boolean
  isFocusedViewingChannel: (slug: string) => boolean
}): boolean {
  if (input.notificationsDisabled) return false
  if (
    input.notification.kind === 'completed' &&
    input.isFocusedViewingChannel(input.notification.projectSlug)
  ) {
    return false
  }
  return true
}

/**
 * Projects a coalesced `ProjectNotificationEvent` into the unified Desktop
 * Alert HUD payload shape with localized state badge and click navigation target.
 */
export function buildProjectHudAlertInput(
  notification: ProjectNotificationEvent,
  options?: {
    locale?: SupportedLocale
    silent?: boolean
    hostId?: string
    hostName?: string
  },
): ProjectHudAlertPayload {
  const locale = options?.locale ?? DEFAULT_LOCALE
  const state: NotificationHudState =
    notification.kind === 'waiting_human'
      ? 'blocked'
      : notification.kind === 'failed'
        ? 'error'
        : 'done'
  const rawEngine = notification.items[0]?.engine ?? 'vela'
  const engine = resolveHudEngine(rawEngine)
  const uniqueThreadIds = new Set(
    notification.items
      .map((item) => item.threadId?.trim())
      .filter((id): id is string => Boolean(id)),
  )
  const singleThreadId =
    uniqueThreadIds.size === 1 ? [...uniqueThreadIds][0] : undefined
  const effectiveHostId =
    options?.hostId && options.hostId !== LOCAL_PROJECT_HOST_ID
      ? options.hostId
      : LOCAL_PROJECT_HOST_ID
  const isRemote = effectiveHostId !== LOCAL_PROJECT_HOST_ID
  const subtitle =
    isRemote && options?.hostName?.trim()
      ? `${notification.projectName} · ${options.hostName.trim()}`
      : notification.projectName
  return {
    engine,
    title: notification.title,
    nativeTitle: notification.title,
    body: notification.body,
    subtitle,
    state,
    stateLabel: defaultHudStateLabel(state, locale),
    silent: options?.silent === true,
    dedupeKey: `project:${effectiveHostId}:${notification.projectSlug}:${singleThreadId ?? 'main'}`,
    navigation: {
      projectSlug: notification.projectSlug,
      ...(singleThreadId ? { threadId: singleThreadId } : {}),
      ...(isRemote ? { hostId: effectiveHostId } : {}),
    },
  }
}

/**
 * Projects a raw `ProjectRuntimeEvent` into a JSON-serializable, secret-free
 * `ProjectsBridgeEvent` safe to cross IPC to renderer windows.
 * Never exposes `VELA_PROJECT_TOKEN`, process `env`, or lock tokens.
 */
export function toProjectsBridgeEvent(
  event: ProjectRuntimeEvent,
): ProjectsBridgeEvent | null {
  switch (event.type) {
    case 'started':
      return {
        type: 'started',
        owner: event.lock.owner,
        socketPath: event.lock.socketPath,
        acquiredAt: event.lock.acquiredAt,
      }
    case 'disposed':
      return { type: 'disposed' }
    case 'project_created':
      return { type: 'project_created', project: event.project }
    case 'project_updated':
      return { type: 'project_updated', project: event.project }
    case 'project_deleted':
      return { type: 'project_deleted', slug: event.slug }
    case 'main_launched':
      return {
        type: 'main_launched',
        projectSlug: event.result.project.slug,
        threadId: event.result.threadId,
        terminalAddress: event.result.terminal.address,
      }
    case 'main_handed_off':
      return {
        type: 'main_handed_off',
        projectSlug: event.result.project.slug,
        previousTerminalAddress:
          event.result.previousMain?.terminalAddress ?? null,
        terminalAddress: event.result.launched.terminal.address,
        threadId: event.result.launched.threadId,
      }
    case 'thread_launched':
      return {
        type: 'thread_launched',
        projectSlug: event.result.project.slug,
        thread: event.result.thread,
      }
    case 'thread_adopted':
      return {
        type: 'thread_adopted',
        projectSlug: event.result.project.slug,
        thread: event.result.thread,
      }
    case 'reconciled': {
      const projectSlugs = event.result.projects.map((p) => p.projectSlug)
      const changedProjectSlugs = event.result.projects
        .filter(
          (p) =>
            p.addedThreads.length > 0 ||
            p.updatedThreads.length > 0 ||
            p.disappearedThreads.length > 0,
        )
        .map((p) => p.projectSlug)
      return {
        type: 'reconciled',
        projectSlugs,
        changedProjectSlugs,
      }
    }
    case 'reconcile_error':
      return {
        type: 'reconcile_error',
        message: event.error.message,
      }
    case 'wake_events':
      return null
    case 'routine_run':
      return { type: 'routine_run', record: event.record }
    case 'project_notification':
      return {
        type: 'project_notification',
        notification: event.notification,
      }
    case 'project_message_appended':
      return {
        type: 'project_message_appended',
        projectSlug: event.projectSlug,
        target: event.target,
        message: event.message,
      }
    case 'project_subscriptions_changed':
      return {
        type: 'project_subscriptions_changed',
        projectSlug: event.projectSlug,
        subscriptions: event.subscriptions,
      }
    case 'project_turn_state_changed':
      return {
        type: 'project_turn_state_changed',
        projectSlug: event.projectSlug,
        target: event.target,
        status: event.status,
      }
    case 'proposal_created':
      return { type: 'proposal_created', proposal: event.proposal }
    case 'proposal_updated':
      return { type: 'proposal_updated', proposal: event.proposal }
    case 'thread_resolved':
      return {
        type: 'thread_resolved',
        projectSlug: event.projectSlug,
        thread: event.thread,
      }
    case 'thread_reopened':
      return {
        type: 'thread_reopened',
        projectSlug: event.projectSlug,
        thread: event.thread,
      }
    case 'thread_worktree_cleaned':
      return {
        type: 'thread_worktree_cleaned',
        projectSlug: event.projectSlug,
        thread: event.thread,
      }
    case 'approval_resolved':
      return {
        type: 'approval_resolved',
        projectSlug: event.projectSlug,
        threadId: event.threadId,
        resolvedVersion: event.resolvedVersion,
        promptFingerprint: event.promptFingerprint,
      }
    case 'thread_slept':
      return {
        type: 'thread_slept',
        projectSlug: event.result.projectSlug,
        threadId: event.result.threadId,
        terminalAddress: event.result.terminalAddress,
        mode: event.result.mode,
      }
    case 'thread_woken':
      return {
        type: 'thread_woken',
        projectSlug: event.projectSlug,
        ...(event.result.thread
          ? {
              threadId: event.result.thread.id,
              terminalAddress: event.result.thread.terminalAddress,
            }
          : {}),
        mode: event.result.mode,
      }
    case 'p2p_approval_requested':
      return { type: 'p2p_approval_requested', request: event.request }
    case 'p2p_approval_resolved':
      return {
        type: 'p2p_approval_resolved',
        request: event.request,
        ...(event.grant ? { grant: event.grant } : {}),
      }
    case 'p2p_message_delivered':
      return { type: 'p2p_message_delivered', receipt: event.receipt }
    case 'p2p_grants_revoked':
      return {
        type: 'p2p_grants_revoked',
        projectSlug: event.projectSlug,
        removedGrants: event.removedGrants,
      }
    case 'thread_todo_updated':
      return {
        type: 'thread_todo_updated',
        projectSlug: event.projectSlug,
        threadId: event.threadId,
        terminalAddress: event.terminalAddress,
        todo: event.todo,
      }
  }
}

/**
 * Collects local filesystem roots visible in Herdr spaces/terminals and active
 * Projects v2 repos/linked folders so Reveal in Finder & Open Folder work cleanly.
 */
export function collectHerdrLocalRoots(
  herdrRuntime: Pick<HerdrRuntime, 'client'> | undefined,
  projectsWiring?: Pick<DesktopProjectsWiring, 'getLocalRoots'> | undefined,
): string[] {
  const roots: string[] = []
  const snapshot = herdrRuntime?.client.getSnapshot()
  if (snapshot) {
    for (const space of snapshot.docs['']?.spaces ?? []) {
      if (space.folder) roots.push(space.folder)
    }
    for (const terminal of snapshot.terminals) {
      if (terminal.machine !== null) continue
      if (terminal.foreground?.cwd) roots.push(terminal.foreground.cwd)
      if (terminal.cwd) roots.push(terminal.cwd)
    }
  }
  if (projectsWiring) {
    for (const root of projectsWiring.getLocalRoots()) {
      roots.push(root)
    }
  }
  return roots
}

function collectLinkedPathsFromNodes(
  nodes: readonly LibraryNode[],
  target: Set<string>,
): void {
  for (const node of nodes) {
    if (node.linkedHostPath) target.add(node.linkedHostPath)
    if (node.children?.length)
      collectLinkedPathsFromNodes(node.children, target)
  }
}

function recordProjectLocalRoots(
  project: ProjectRecord,
  target: Set<string>,
): void {
  for (const repo of project.repos) {
    if (repo.machine === null && repo.path.trim()) {
      target.add(repo.path.trim())
    }
  }
}

export function createDesktopProjectsWiring(
  options: DesktopProjectsWiringOptions,
): DesktopProjectsWiring {
  const router = options.router ?? createHostServiceRouter()
  const readPendingCalls = (address: string) =>
    readPendingApprovalToolCalls(
      options.herdrRuntime.transcriptService,
      address,
    )
  let cachedLocalRoots = new Set<string>()
  let rootsRefreshGen = 0
  let disposed = false
  const activeRoutineAborts = new Set<() => void>()

  const defaultRoutineExecutor = createDesktopRoutineExecutor({
    herdrRuntime: options.herdrRuntime,
    getRuntime: () => runtime,
    isDisposed: () => disposed,
    activeAborts: activeRoutineAborts,
    timeoutMs: options.routineTimeoutMs,
  })

  const runtime = new ProjectRuntime({
    ...options.runtimeOptions,
    herdr: {
      client: options.herdrRuntime.client,
      worktreeService: options.herdrRuntime.worktreeService,
      clientPresence: options.herdrRuntime.clientPresence,
      isMainWindowFocused: options.isMainWindowFocused,
      transcriptService: options.herdrRuntime.transcriptService,
      sleepService: options.herdrRuntime.sleepService,
      approval: {
        getApproval: (address, opts) =>
          getHerdrApproval(options.herdrRuntime.client, address, {
            probeUnreported: opts?.probeUnreported,
            readPendingCalls,
          }),
        resolveApproval: (input) =>
          resolveHerdrApproval(options.herdrRuntime.client, input, {
            readPendingCalls,
          }),
      },
      setProjectTerminalReplacer: (replacer) =>
        options.herdrRuntime.setProjectTerminalReplacer(replacer),
      subscribeSnapshot: (listener) =>
        options.herdrRuntime.subscribeSnapshot(listener),
    },
    paths: { agentDir: options.agentDir },
    controllerOwner: options.controllerOwner ?? 'desktop',
    getDefaultBypassPermissions:
      options.runtimeOptions?.getDefaultBypassPermissions ??
      (() => options.herdrRuntime.getSettings().bypassPermissionsByDefault),
    getDefaultInjectHostContext:
      options.runtimeOptions?.getDefaultInjectHostContext ??
      (() => options.herdrRuntime.getSettings().injectHostContext),
    routineExecutor:
      options.runtimeOptions?.routineExecutor === undefined
        ? defaultRoutineExecutor
        : options.runtimeOptions.routineExecutor,
    onError: options.onError,
  })

  const refreshProjectRootsCache = async () => {
    const gen = ++rootsRefreshGen
    try {
      const list = await runtime.listProjects({ includeArchived: false })
      const next = new Set<string>()
      for (const proj of list) {
        recordProjectLocalRoots(proj, next)
        const layout = runtime.store.layoutFor(proj.slug)
        next.add(layout.workspaceDir)
        next.add(layout.libraryDir)
        const linked = await runtime.libraryService
          .listLinkedFolders(proj.slug)
          .catch(() => [])
        for (const item of linked) {
          if (item.hostPath) next.add(item.hostPath)
        }
      }
      if (gen === rootsRefreshGen && !disposed) {
        cachedLocalRoots = next
      }
    } catch {
      // Best-effort root discovery; never block runtime startup.
    }
  }

  const eventListeners = new Set<(event: ProjectsBridgeEvent) => void>()
  const unsubscribeRuntime = runtime.subscribe((rawEvent) => {
    if (
      rawEvent.type === 'project_created' ||
      rawEvent.type === 'project_updated' ||
      rawEvent.type === 'project_deleted'
    ) {
      void refreshProjectRootsCache()
    }
    const projected = toProjectsBridgeEvent(rawEvent)
    if (!projected) return
    for (const listener of [...eventListeners]) {
      try {
        listener(projected)
      } catch (error) {
        options.onError?.(
          error instanceof Error ? error : new Error(String(error)),
        )
      }
    }
  })

  let domainHandle: HostDomainHandle | null = null
  let socketServer: ProjectRpcSocketServerHandle | null = null
  let pastSessionsBridge: ProjectsPastSessionsBridge | null = null
  let startPromise: Promise<void> | null = null
  let disposePromise: Promise<void> | null = null
  let started = false

  const start = async (): Promise<void> => {
    if (disposed) {
      throw new Error('Desktop Projects wiring is already disposed.')
    }
    if (started && socketServer) return
    if (startPromise) return await startPromise
    startPromise = (async () => {
      await runtime.start()
      if (disposed) {
        await runtime.dispose().catch(() => {})
        return
      }
      domainHandle = registerProjectsDomain(router, runtime, { replace: true })
      try {
        socketServer = await startProjectsRpcSocketServer({
          runtime,
          router,
          socketPath: options.socketPath,
          onError: options.onError,
        })
      } catch (error) {
        domainHandle.dispose()
        domainHandle = null
        await runtime.dispose().catch(() => {})
        throw error
      }
      if (disposed) {
        const handle = socketServer
        socketServer = null
        await handle?.close().catch(() => {})
        domainHandle?.dispose()
        domainHandle = null
        await runtime.dispose().catch(() => {})
        return
      }
      started = true
      pastSessionsBridge = attachProjectsPastSessionsBridge(
        runtime,
        options.herdrRuntime,
      )
      void pastSessionsBridge.refresh()
      void refreshProjectRootsCache()
    })()
    try {
      await startPromise
    } finally {
      startPromise = null
    }
  }

  const dispose = async (): Promise<void> => {
    if (disposePromise) return await disposePromise
    disposePromise = (async () => {
      disposed = true
      started = false
      for (const abort of [...activeRoutineAborts]) {
        abort()
      }
      activeRoutineAborts.clear()
      unsubscribeRuntime()
      pastSessionsBridge?.dispose()
      pastSessionsBridge = null
      eventListeners.clear()
      await startPromise?.catch(() => {})
      const handle = socketServer
      socketServer = null
      if (handle) {
        await handle.close().catch(() => {})
      }
      domainHandle?.dispose()
      domainHandle = null
      await runtime.dispose()
    })()
    return await disposePromise
  }

  return {
    runtime,
    router,
    getActiveRuntime: () => (started && !disposed ? runtime : undefined),
    getSocketServer: () => socketServer,
    getLocalRoots: () => [...cachedLocalRoots],
    start,
    subscribeEvents(listener) {
      if (disposed) return () => {}
      eventListeners.add(listener)
      return () => {
        eventListeners.delete(listener)
      }
    },
    async dispatchLocalRequest(request: unknown): Promise<unknown> {
      if (disposed || !started) {
        return Promise.reject(
          new Error(
            disposed
              ? 'Desktop Projects wiring is disposed.'
              : 'Desktop Projects wiring has not started.',
          ),
        )
      }
      const result = await router.dispatch('projects', request, {
        caller: 'local-electron-only',
      })
      if (request && typeof request === 'object') {
        const method = (request as { method?: unknown }).method
        const action = (request as { action?: unknown }).action
        if (
          method === 'updateProject' ||
          method === 'archiveProject' ||
          method === 'deleteProject' ||
          (method === 'library' &&
            (action === 'linkFolder' ||
              action === 'unlinkFolder' ||
              action === 'removeEntry'))
        ) {
          await refreshProjectRootsCache()
        } else if (
          method === 'library' &&
          action === 'listTree' &&
          result &&
          typeof result === 'object' &&
          Array.isArray((result as LibraryTreeResult).nodes)
        ) {
          collectLinkedPathsFromNodes(
            (result as LibraryTreeResult).nodes,
            cachedLocalRoots,
          )
        }
      }
      return result
    },
    dispose,
  }
}
