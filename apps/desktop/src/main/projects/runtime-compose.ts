/**
 * Composition root for `ProjectRuntime`: instantiates and wires the Projects
 * domain services around shared dependency bags and the single
 * `ManagedTerminalLifecycle` owner lease.
 */

import { randomUUID } from 'node:crypto'
import type { Message } from '../../shared/bridge-messages.ts'
import { normalizeUserTurnDisplay } from '../../shared/display-projection/plain-preview.ts'
import type { HerdrSnapshot, HerdrTerminal } from '../../shared/herdr.ts'
import type {
  ProjectThreadRef,
  ProjectThreadTodoSummary,
} from '../../shared/projects.ts'
import { launchHerdrTerminal } from '../herdr/launch.ts'
import {
  createManagedTerminalLifecycle,
  isTerminalNotFoundError,
  type ManagedTerminalLifecycle,
} from '../herdr/terminal-lifecycle/index.ts'
import { ProjectHandoffService } from './handoff.ts'
import {
  type LaunchMainOptions,
  ProjectLauncher,
  type ProjectMcpSessionProvider,
} from './launcher.ts'
import { ProjectLibraryService } from './library-service.ts'
import { ProjectMemoryService } from './memory-service.ts'
import { ProjectOrchestrator } from './orchestrator.ts'
import { ProjectP2PGateway } from './p2p-gateway.ts'
import {
  deliverViaProjectHerdrHost,
  type ProjectHarnessCallbacks,
  type ProjectRuntimeEvent,
  type ProjectRuntimeHerdrHost,
  type ProjectRuntimeOptions,
} from './project-context.ts'
import { ProjectRoutinesService } from './routines-service.ts'
import { ProjectRpcAuthService } from './rpc-auth.ts'
import {
  createProjectSleepWakeDelegate,
  ProjectThreadTokenTracker,
} from './rpc-auth-reconcile.ts'
import { ProjectSleepPolicy } from './sleep-policy.ts'
import { ProjectStore } from './store.ts'
import { createProjectTerminalOwnerLease } from './terminal-replacement.ts'
import { requireProjectThread } from './thread-status.ts'
import { ProjectTodoTracker } from './todo-projector.ts'
import { ProjectV3Harness } from './v3-harness.ts'
import { ProjectWorktreeGcService } from './worktree-gc.ts'

export function composeProjectRuntimeServices(
  input: Omit<ProjectHarnessCallbacks, 'launchMain'> & {
    options: ProjectRuntimeOptions
    now: () => number
    persistedSessionLabels: Set<string>
    isDisposed: () => boolean
    getRemoteApiBaseUrl: () => string | null
    emit: (event: ProjectRuntimeEvent) => void
    onError: (cause: unknown) => void
    serializeAuth: <T>(fn: () => Promise<T>) => Promise<T>
    launchMain: (
      slug: string,
      opts?: LaunchMainOptions,
    ) => ReturnType<ProjectHarnessCallbacks['launchMain']>
  },
) {
  const { options, now, emit, onError, serializeAuth } = input
  const herdr = options.herdr
  const ownedLifecycle: ManagedTerminalLifecycle | null =
    herdr.terminalLifecycle
      ? null
      : createManagedTerminalLifecycle({
          client: herdr.client,
          launchTerminal: (runInput, extra) =>
            launchHerdrTerminal(herdr.client, runInput, {
              ...options.launchOptions,
              worktreeService: herdr.worktreeService,
              ...extra,
            }),
          now,
        })
  const terminalLifecycle: ManagedTerminalLifecycle =
    herdr.terminalLifecycle ?? ownedLifecycle!
  const effectiveHerdr: ProjectRuntimeHerdrHost = herdr.terminalLifecycle
    ? herdr
    : { ...herdr, terminalLifecycle }
  const idGenerator =
    options.idGenerator ?? (() => randomUUID().replaceAll('-', '').slice(0, 12))
  const tokenTracker = new ProjectThreadTokenTracker()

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
      onPersistError: onError,
    })

  const revokeThread = (slug: string, threadId: string) => {
    rpcAuth.revokeThreadTokens(slug, threadId)
  }
  const onRolledBack = ({
    projectSlug,
    threadId,
  }: {
    projectSlug: string
    threadId: string
  }) => revokeThread(projectSlug, threadId)

  let v3!: ProjectV3Harness
  let orchestrator!: ProjectOrchestrator
  let p2pGateway!: ProjectP2PGateway

  const mcpSessionProvider: ProjectMcpSessionProvider = (ctx) =>
    v3.mcpSessionProvider(ctx)

  const baseDeps = {
    store,
    herdrClient: herdr.client,
    worktreeService: herdr.worktreeService,
    idGenerator,
    now,
    onEvent: emit,
    onError,
  }
  const idDeps = {
    resolveActiveBinding: herdr.transcriptService?.resolveActiveBinding
      ? (addr: string) => herdr.transcriptService!.resolveActiveBinding!(addr)
      : null,
    resolveSessionIdentity: options.resolveSessionIdentity ?? null,
    persistedSessionLabels: input.persistedSessionLabels,
  }
  const launchDeps = {
    ...baseDeps,
    ...idDeps,
    launchOptions: options.launchOptions,
    getDefaultBypassPermissions: options.getDefaultBypassPermissions,
    getDefaultInjectHostContext: options.getDefaultInjectHostContext,
    mcpSessionProvider,
  }

  const launcher = new ProjectLauncher({
    ...launchDeps,
    libraryService,
    onLaunchRolledBack: onRolledBack,
  })
  const handoff = new ProjectHandoffService({
    ...baseDeps,
    ...idDeps,
    launcher,
    terminalLifecycle: herdr.terminalLifecycle ?? null,
    onMainRolledBack: onRolledBack,
  })
  const sleepPolicy = new ProjectSleepPolicy({
    ...launchDeps,
    terminalLifecycle: herdr.terminalLifecycle ?? null,
    sleepService: herdr.sleepService ?? null,
    onRevokeThreadTokens: revokeThread,
    onRevokeMainTokens: (slug) => {
      rpcAuth.revokeProjectRoleTokens(slug, 'main')
    },
    serializeMainWake: serializeAuth,
    checkOngoingBeforeSleep: herdr.ongoingService
      ? (a) => herdr.ongoingService!.checkIsOngoingFresh(a)
      : undefined,
    checkActiveSubagentsBeforeSleep: herdr.activeSubagentsService
      ? (a) => herdr.activeSubagentsService!.checkHasActiveSubagentsFresh(a)
      : undefined,
    ...options.sleepPolicyOptions,
  })

  v3 = new ProjectV3Harness({
    store,
    memoryService,
    libraryService,
    getP2PGateway: () => p2pGateway,
    rpcAuth,
    herdr: effectiveHerdr,
    sleepPolicy,
    getOrchestrator: () => orchestrator,
    launchMain: input.launchMain,
    spawnThread: input.spawnThread,
    proposeThreads: input.proposeThreads,
    resolveThread: input.resolveThread,
    mintAndFlushToken: async (ctx) => {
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
    },
    getRemoteApiBaseUrl: input.getRemoteApiBaseUrl,
    isDisposed: input.isDisposed,
    emit,
    reportBackgroundError: onError,
    idGenerator,
    now,
    v3Options: options.v3Options,
  })

  const withSleep = { ...baseDeps, sleepPolicy }
  const worktreeGc = new ProjectWorktreeGcService({
    ...withSleep,
    serializeCleanup: serializeAuth,
    onRevokeThreadTokens: revokeThread,
    ...options.worktreeGcOptions,
  })
  orchestrator = new ProjectOrchestrator({
    ...withSleep,
    launcher,
    transcriptService: herdr.transcriptService,
    approval: herdr.approval,
    onProposalCreated: ({ projectSlug, proposal }) =>
      v3.handleProposalCreated(projectSlug, proposal),
    onProposedThreadStarted: (info) => v3.handleProposedThreadStarted(info),
    onThreadResolved: ({ projectSlug, thread }) =>
      v3.clearThreadState(projectSlug, thread.id),
  })
  const routines = new ProjectRoutinesService({
    ...baseDeps,
    executor: options.routineExecutor ?? null,
    pollIntervalMs: options.routinePollIntervalMs,
    onRunRecorded: (record) => emit({ type: 'routine_run', record }),
    onNonSilentRun: (p, r, rec) => v3.handleRoutineNonSilentRun(p, r, rec),
  })
  p2pGateway = new ProjectP2PGateway({
    ...withSleep,
    launchMain: input.launchMain,
    deliverViaWake: v3.deliverP2PToMain,
    ...options.p2pOptions,
  })

  const wakeTerminal = createProjectSleepWakeDelegate({
    isDisposed: input.isDisposed,
    store,
    herdr,
    sleepPolicy,
    wakeThread: (s, id) => serializeAuth(() => sleepPolicy.wakeThread(s, id)),
  })
  const ownerLeaseCtrl = createProjectTerminalOwnerLease({
    isDisposed: input.isDisposed,
    runSerializedWithAuthFlush: serializeAuth,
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
    onTerminalForgotten: (address) => {
      v3.handleTerminalForgotten(address)
    },
    onMainTerminalChanged: (slug) => {
      queueMicrotask(() => {
        void v3.onMainSessionChanged(slug).catch(onError)
      })
    },
    emit,
    reportBackgroundError: onError,
  })

  const attachHerdrLifecycle = (): (() => void) => {
    if (herdr.terminalLifecycle) {
      return herdr.terminalLifecycle.registerOwnerLease(ownerLeaseCtrl.lease)
    }
    const releaseOwned = terminalLifecycle.registerOwnerLease(
      ownerLeaseCtrl.lease,
    )
    herdr.sleepService?.setWakeDelegate?.(wakeTerminal)
    herdr.setProjectTerminalReplacer?.(ownerLeaseCtrl.replacer)
    return () => {
      releaseOwned()
      herdr.sleepService?.setWakeDelegate?.(null)
      herdr.setProjectTerminalReplacer?.(null)
    }
  }
  const todoTracker = new ProjectTodoTracker({
    store,
    getSnapshot: () => herdr.client.getSnapshot(),
    getTranscript: herdr.transcriptService
      ? (t, full, fresh) =>
          herdr.transcriptService!.getTranscript(t, full, fresh)
      : undefined,
    emit,
  })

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
    todoTracker,
    tokenTracker,
    terminalLifecycle,
    disposeOwnedLifecycle: () => {
      ownedLifecycle?.dispose()
    },
    attachHerdrLifecycle,
    prepareReconcileSnapshot: async (snapshot: HerdrSnapshot) =>
      sleepPolicy.augmentReconcileSnapshot(
        await ownerLeaseCtrl.prepareReconcileSnapshot(snapshot),
      ),
    clearPendingDetach: ownerLeaseCtrl.clearPendingDetach,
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
  const { thread } = await requireProjectThread(
    input.store,
    input.slug,
    input.threadId,
  )
  const terminal =
    input.herdr.client
      .getSnapshot()
      .terminals.find((t) => t.address === thread.terminalAddress) ??
    (await input.herdr.client.get(thread.terminalAddress).catch(() => null))
  const limit = Math.min(200, Math.max(1, input.limit ?? 20))
  let messages: Message[] = []
  let todo: ProjectThreadTodoSummary | null = null
  if (input.herdr.transcriptService) {
    const tr = await input.herdr.transcriptService
      .getTranscript(thread.terminalAddress, false, input.fresh ?? false)
      .catch(() => null)
    if (tr) {
      messages = tr.messages
        .slice(-limit)
        .map((m) =>
          m.role === 'user'
            ? { ...m, text: normalizeUserTurnDisplay(m.text).displayText }
            : m,
        )
      todo = input.todoTracker.project(tr)
    }
  }
  const screen =
    (input.includeScreen || messages.length === 0) &&
    terminal?.state === 'live' &&
    input.herdr.client.readScreen
      ? ((
          await input.herdr.client
            .readScreen(thread.terminalAddress)
            .catch(() => null)
        )?.text ?? null)
      : null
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
  const { project, thread } = await requireProjectThread(
    input.store,
    input.slug,
    input.threadId,
    { allowArchived: false, action: 'steering threads' },
  )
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
    targetAddress = (await input.reopenThread(project.slug, thread.id))
      .terminalAddress
    wokeThread = true
  } else {
    const snap = input.herdr.client.getSnapshot()
    const live = snap.terminals.find((t) => t.address === targetAddress)
    const needsWake =
      Boolean(snap.sleeping?.[targetAddress]) || live?.state !== 'live'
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
      targetTerminal = live
    }
  }
  const assertNotBlocked = () => {
    const active = input.herdr.client
      .getSnapshot()
      .terminals.find((t) => t.address === targetAddress)
    if (input.force !== true && active?.status?.state === 'blocked') {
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
