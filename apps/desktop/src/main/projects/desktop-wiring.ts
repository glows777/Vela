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

import type { ProjectsBridgeEvent } from '../../shared/projects-bridge.ts'
import { extractPendingToolCalls } from '../herdr/approval-prompt-align.ts'
import {
  getHerdrApproval,
  resolveHerdrApproval,
} from '../herdr/approval-service.ts'
import type { HerdrRuntime } from '../herdr/runtime.ts'
import {
  createHostServiceRouter,
  type HostDomainHandle,
  type HostServiceRouter,
} from '../protocol-router/index.ts'
import { registerProjectsDomain } from './router-domain.ts'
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
  start(): Promise<void>
  subscribeEvents(listener: (event: ProjectsBridgeEvent) => void): () => void
  dispatchLocalRequest(request: unknown): Promise<unknown>
  dispose(): Promise<void>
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
    case 'main_wake_dispatched':
      return {
        type: 'main_wake_dispatched',
        projectSlug: event.result.projectSlug,
        delivered: event.result.delivered,
        itemCount: event.result.events.length,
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
 * Collects local filesystem roots visible in Herdr spaces and terminals so
 * Desktop path-reveal / open-folder helpers work with zero `vela daemon`.
 */
export function collectHerdrLocalRoots(
  herdrRuntime: Pick<HerdrRuntime, 'client'> | undefined,
): string[] {
  const snapshot = herdrRuntime?.client.getSnapshot()
  if (!snapshot) return []
  const roots: string[] = []
  for (const space of snapshot.docs['']?.spaces ?? []) {
    if (space.folder) roots.push(space.folder)
  }
  for (const terminal of snapshot.terminals) {
    if (terminal.machine !== null) continue
    if (terminal.foreground?.cwd) roots.push(terminal.foreground.cwd)
    if (terminal.cwd) roots.push(terminal.cwd)
  }
  return roots
}

export function createDesktopProjectsWiring(
  options: DesktopProjectsWiringOptions,
): DesktopProjectsWiring {
  const router = options.router ?? createHostServiceRouter()
  const readPendingCalls = async (address: string) => {
    const state = await options.herdrRuntime.transcriptService
      .getTranscript(address, false, false)
      .catch(() => null)
    return state ? extractPendingToolCalls(state.messages) : []
  }
  const runtime = new ProjectRuntime({
    herdr: {
      client: options.herdrRuntime.client,
      worktreeService: options.herdrRuntime.worktreeService,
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
      subscribeSnapshot: (listener) =>
        options.herdrRuntime.subscribeSnapshot(listener),
    },
    paths: { agentDir: options.agentDir },
    controllerOwner: options.controllerOwner ?? 'desktop',
    onError: options.onError,
    ...options.runtimeOptions,
  })

  const eventListeners = new Set<(event: ProjectsBridgeEvent) => void>()
  const unsubscribeRuntime = runtime.subscribe((rawEvent) => {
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
  let startPromise: Promise<void> | null = null
  let disposePromise: Promise<void> | null = null
  let started = false
  let disposed = false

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
      unsubscribeRuntime()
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
    start,
    subscribeEvents(listener) {
      if (disposed) return () => {}
      eventListeners.add(listener)
      return () => {
        eventListeners.delete(listener)
      }
    },
    dispatchLocalRequest(request: unknown): Promise<unknown> {
      if (disposed || !started) {
        return Promise.reject(
          new Error(
            disposed
              ? 'Desktop Projects wiring is disposed.'
              : 'Desktop Projects wiring has not started.',
          ),
        )
      }
      return router.dispatch('projects', request, {
        caller: 'local-electron-only',
      })
    },
    dispose,
  }
}
