/**
 * Shared typed `ProjectContext` domain spine and runtime helpers for Vela
 * Projects v3 — centralizes active target/terminal lookups, sleeping checks,
 * attachment uploads, managed text delivery, Todo tracking, and thread view
 * helpers so controllers never pass 20-field callback bags.
 */

import type {
  HerdrQueueAttachmentInput,
  HerdrSnapshot,
  HerdrTerminal,
  HerdrWakeTerminalResult,
} from '../../shared/herdr.ts'
import {
  PROJECT_THREAD_LABEL_KEY,
  type ProjectAttachedOutput,
  type ProjectMessage,
  type ProjectRecord,
  type ProjectThreadRef,
  type ProjectThreadTodoSummary,
} from '../../shared/projects.ts'
import type { ProjectsBridgeEvent } from '../../shared/projects-bridge.ts'
import type { HerdrClientPresence } from '../herdr/client-presence.ts'
import type { HerdrLaunchOptions } from '../herdr/launch.ts'
import type { SessionBinding } from '../herdr/parsers/types.ts'
import type { HerdrProjectTerminalReplacer } from '../herdr/project-relaunch.ts'
import type { HerdrQueueService } from '../herdr/queue-service.ts'
import type { HerdrRewindService } from '../herdr/rewind.ts'
import {
  deliverManagedTerminalText,
  type HubDeliverTextInput,
  type ManagedTerminalDeliverTextResult,
  type ManagedTerminalLifecycle,
} from '../herdr/terminal-lifecycle/index.ts'
import type { HerdrTranscriptService } from '../herdr/transcript-service.ts'
import type { GitWorktreeService } from '../herdr/worktree-service.ts'
import type { ProjectChannelStore } from './channel-store.ts'
import type {
  ProjectEventWatcher,
  ProjectEventWatcherOptions,
} from './event-watcher.ts'
import type { HandoffMainResult } from './handoff.ts'
import type {
  AdoptTerminalResult,
  LaunchMainResult,
  LaunchWorkerThreadInput,
  LaunchWorkerThreadResult,
  ProjectHerdrClient,
} from './launcher.ts'
import type {
  ProjectLibraryService,
  ProjectLibraryServiceOptions,
} from './library-service.ts'
import type {
  ProjectMemoryService,
  ProjectMemoryServiceOptions,
} from './memory-service.ts'
import type {
  ProjectApprovalAdapter,
  ProjectOrchestrator,
  ProjectOrchestratorEvent,
  ProposeThreadItemInput,
  ProposeThreadsOptions,
} from './orchestrator.ts'
import type {
  ProjectP2PGateway,
  ProjectP2PGatewayEvent,
  ProjectP2PGatewayOptions,
} from './p2p-gateway.ts'
import type { ProjectPathsOptions } from './paths.ts'
import type { ProjectPresenceTracker } from './presence.ts'
import type {
  ProjectSessionIdentityResolver,
  ReconcileResult,
  ReconcileWakeEvent,
} from './reconciler.ts'
import type { ProjectRoutineExecutor } from './routines-service.ts'
import type { ProjectRpcAuthService } from './rpc-auth.ts'
import type {
  ProjectSleepPolicy,
  ProjectSleepPolicyEvent,
  ProjectSleepServiceAdapter,
} from './sleep-policy.ts'
import type {
  ProjectsControllerLockInfo,
  ProjectsControllerLockOptions,
} from './socket-lock.ts'
import type { ProjectStore } from './store.ts'
import { requireProject, requireProjectThread } from './thread-status.ts'
import type {
  ProjectWakeScheduler,
  ProjectWakeSchedulerOptions,
  ProjectWakeTarget,
  WakeTimerDriver,
} from './wake-scheduler.ts'
import type { ProjectWorktreeGcEvent } from './worktree-gc.ts'

type BlockedWakeRecoveryOptions = {
  pollIntervalMs?: number
  timeoutMs?: number
  timers?: WakeTimerDriver
}

export type ProjectV3HarnessOptions = {
  mcpServer?: { enabled?: boolean; port?: number }
  eventWatcher?: Omit<
    ProjectEventWatcherOptions,
    'root' | 'onEvent' | 'onChanged' | 'onError' | 'now'
  >
  wakeScheduler?: Pick<
    ProjectWakeSchedulerOptions,
    | 'timeLimitMs'
    | 'quietWindowMs'
    | 'quietDraftPollMs'
    | 'catchUpMs'
    | 'maxUnclosedTurnNudges'
    | 'unstartedWakeGraceMs'
    | 'timers'
  >
  presence?: {
    activeWindowMs?: number
    awayThresholdMs?: number
    recentWindowMs?: number
  }
  blockedWakeRecovery?: BlockedWakeRecoveryOptions
}

export type ProjectHarnessCallbacks = {
  launchMain: (
    slug: string,
    opts?: {
      engineOverride?: Partial<ProjectRecord['engineDefaults']['coordinator']>
    },
  ) => Promise<LaunchMainResult>
  spawnThread: (
    slug: string,
    input: LaunchWorkerThreadInput,
  ) => Promise<LaunchWorkerThreadResult>
  proposeThreads: (
    slug: string,
    proposals: readonly ProposeThreadItemInput[],
    opts?: ProposeThreadsOptions,
  ) => ReturnType<ProjectOrchestrator['proposeThreads']>
  resolveThread: (slug: string, threadId: string) => Promise<ProjectThreadRef>
}

export type ProjectRuntimeHerdrHost = {
  readonly client: ProjectHerdrClient
  readonly worktreeService: GitWorktreeService
  readonly terminalLifecycle?: ManagedTerminalLifecycle | null
  readonly clientPresence?: Pick<
    HerdrClientPresence,
    'activeTerminals' | 'hasGuiDraft'
  > | null
  readonly isMainWindowFocused?: () => boolean
  readonly transcriptService?: Pick<
    HerdrTranscriptService,
    'getTranscript' | 'onUpdate'
  > & {
    resolveActiveBinding?(
      address: string,
    ): Promise<{ binding: SessionBinding } | null>
    notifySent?(address: string): void
  }
  readonly rewindService?: Pick<
    HerdrRewindService,
    'listRewindPoints' | 'previewRewind' | 'executeRewind'
  > | null
  readonly queueService?: Pick<HerdrQueueService, 'pauseOnInterrupt'> | null
  readonly sleepService?:
    | (ProjectSleepServiceAdapter & {
        setWakeDelegate?(
          delegate:
            | ((address: string) => Promise<HerdrWakeTerminalResult | null>)
            | null,
        ): void
      })
    | null
  readonly ongoingService?: {
    checkIsOngoingFresh(address: string): Promise<boolean>
  } | null
  readonly activeSubagentsService?: {
    checkHasActiveSubagentsFresh(address: string): Promise<boolean>
  } | null
  readonly approval?: ProjectApprovalAdapter | null
  setProjectTerminalReplacer?(
    replacer: HerdrProjectTerminalReplacer | null,
  ): void
  subscribeSnapshot(listener: (snapshot: HerdrSnapshot) => void): () => void
}

export type ProjectRuntimeEvent =
  | { type: 'started'; lock: ProjectsControllerLockInfo }
  | { type: 'disposed' }
  | { type: 'project_created'; project: ProjectRecord }
  | { type: 'project_updated'; project: ProjectRecord }
  | { type: 'project_deleted'; slug: string }
  | { type: 'main_launched'; result: LaunchMainResult }
  | { type: 'main_handed_off'; result: HandoffMainResult }
  | { type: 'thread_adopted'; result: AdoptTerminalResult }
  | { type: 'reconciled'; result: ReconcileResult }
  | { type: 'reconcile_error'; error: Error }
  | { type: 'wake_events'; events: ReconcileWakeEvent[] }
  | Extract<
      ProjectsBridgeEvent,
      {
        type:
          | 'routine_run'
          | 'project_notification'
          | 'project_message_appended'
          | 'project_messages_replaced'
          | 'project_queue_changed'
          | 'project_subscriptions_changed'
          | 'project_turn_state_changed'
      }
    >
  | ProjectOrchestratorEvent
  | ProjectSleepPolicyEvent
  | ProjectWorktreeGcEvent
  | ProjectP2PGatewayEvent
  | {
      type: 'thread_todo_updated'
      projectSlug: string
      threadId: string
      terminalAddress: string
      todo: ProjectThreadTodoSummary | null
    }

export type ProjectRuntimeState = {
  started: boolean
  disposed: boolean
  lock: ProjectsControllerLockInfo | null
  lastReconcile: ReconcileResult | null
}

export type ProjectRuntimeOptions = {
  herdr: ProjectRuntimeHerdrHost
  paths?: ProjectPathsOptions
  store?: ProjectStore
  memoryService?: ProjectMemoryService
  libraryService?: ProjectLibraryService
  memoryOptions?: Omit<ProjectMemoryServiceOptions, 'store'>
  libraryOptions?: Omit<ProjectLibraryServiceOptions, 'store'>
  controllerOwner?: string
  lockOptions?: Omit<ProjectsControllerLockOptions, 'owner'>
  launchOptions?: Omit<HerdrLaunchOptions, 'worktreeService'>
  getDefaultBypassPermissions?: () => boolean
  getDefaultInjectHostContext?: () => boolean
  remoteApiBaseUrl?: string | null
  rpcAuth?: ProjectRpcAuthService
  p2pOptions?: Pick<
    ProjectP2PGatewayOptions,
    'defaultAskTimeoutMs' | 'sendRetryDelaysMs'
  >
  resolveSessionIdentity?: ProjectSessionIdentityResolver | null
  v3Options?: ProjectV3HarnessOptions
  routineExecutor?: ProjectRoutineExecutor | null
  routinePollIntervalMs?: number
  sleepPolicyOptions?: {
    doneIdleMs?: number
    idleThreadMs?: number
    sweepIntervalMs?: number
    maxSleepPerSweep?: number
    isTerminalViewed?: (address: string) => boolean
  }
  worktreeGcOptions?: {
    graceMs?: number
    landedGraceMs?: number
    sweepIntervalMs?: number
  }
  onError?: (error: Error) => void
  idGenerator?: () => string
  now?: () => number
}

export type ProjectTargetContext = {
  project: ProjectRecord
  thread: ProjectThreadRef | null
  wakeTarget: ProjectWakeTarget
  terminalAddress: string | null
  terminal: HerdrTerminal | null
  isSleeping: boolean
  isLiveAwake: boolean
  sessionThreadId: string
}

/** Shared typed domain context passed across Projects v3 controllers. */
export type ProjectContext = ProjectHarnessCallbacks & {
  readonly store: ProjectStore
  readonly memoryService: ProjectMemoryService
  readonly libraryService?: ProjectLibraryService
  readonly rpcAuth: ProjectRpcAuthService
  readonly herdr: ProjectRuntimeHerdrHost
  readonly sleepPolicy: ProjectSleepPolicy
  readonly channelStore: ProjectChannelStore
  readonly presence: ProjectPresenceTracker
  readonly eventWatcher: ProjectEventWatcher
  readonly wakeScheduler: ProjectWakeScheduler
  readonly getOrchestrator: () => ProjectOrchestrator
  readonly getP2PGateway?: () => ProjectP2PGateway | undefined
  readonly mintAndFlushToken: (ctx: {
    project: { id: string; slug: string }
    threadId: string
    role: 'main' | 'thread'
  }) => Promise<string>
  readonly getRemoteApiBaseUrl: () => string | null
  readonly isDisposed: () => boolean
  readonly emit: (event: ProjectRuntimeEvent) => void
  readonly reportBackgroundError: (cause: unknown) => void
  readonly idGenerator: () => string
  readonly now: () => number
  readonly v3Options?: ProjectV3HarnessOptions
  isTerminalSleeping(address: string, snap?: HerdrSnapshot): boolean
  resolveTarget(
    slug: string,
    target: 'channel' | string,
    opts?: { allowArchived?: boolean },
  ): Promise<ProjectTargetContext>
  deliverText(
    input: HubDeliverTextInput,
  ): Promise<ManagedTerminalDeliverTextResult>
  appendAndEmitHumanMessage(
    slug: string,
    target: 'channel' | string,
    content: string,
    opts?: {
      quoteMessageId?: string
      attachedOutputs?: ProjectAttachedOutput[]
    },
  ): Promise<{ project: ProjectRecord; message: ProjectMessage }>
  prepareHumanAttachments(
    slug: string,
    target: 'channel' | string,
    content: string,
    opts?: {
      attachedOutputs?: ProjectAttachedOutput[]
      attachments?: HerdrQueueAttachmentInput[]
    },
  ): Promise<{
    attachedOutputs?: ProjectAttachedOutput[]
    wakeContent: string
    deferredAttachments?: HerdrQueueAttachmentInput[]
  }>
}

export function toProjectWakeTarget(
  target: 'channel' | string,
): ProjectWakeTarget {
  return target === 'channel'
    ? { role: 'coordinator' }
    : { role: 'thread', threadId: target }
}

/** Routes all Project text deliveries through `ManagedTerminalLifecycle` or the shared engine. */
export function deliverViaProjectHerdrHost(
  herdr: Pick<ProjectRuntimeHerdrHost, 'client' | 'terminalLifecycle'>,
  input: HubDeliverTextInput,
): Promise<ManagedTerminalDeliverTextResult> {
  const full = { ...input, client: input.client ?? herdr.client }
  return herdr.terminalLifecycle
    ? herdr.terminalLifecycle.deliverText(full)
    : deliverManagedTerminalText(full)
}

/** Shared attachment upload helper for live human sends and deferred wake sends. */
export async function uploadProjectAttachments(
  herdr: Pick<ProjectRuntimeHerdrHost, 'client'>,
  address: string,
  attachments: readonly HerdrQueueAttachmentInput[],
): Promise<{
  paths: string[]
  uploads: Array<{ label: string; path: string }>
}> {
  if (!herdr.client.put) {
    throw new Error(
      'Cannot upload project message attachments: herdrClient.put is unavailable.',
    )
  }
  const paths: string[] = []
  const uploads: Array<{ label: string; path: string }> = []
  for (const att of attachments) {
    const label = att.name.trim()
    if (!label) throw new Error('Attachment name cannot be empty.')
    const uploaded = await herdr.client.put(address, label, att.dataBase64)
    paths.push(uploaded.path)
    uploads.push({ label, path: uploaded.path })
  }
  return { paths, uploads }
}

export function createProjectContextHelpers(base: {
  store: ProjectStore
  herdr: ProjectRuntimeHerdrHost
  sleepPolicy: ProjectSleepPolicy
  channelStore: ProjectChannelStore
  emit: (event: ProjectRuntimeEvent) => void
}): Pick<
  ProjectContext,
  | 'isTerminalSleeping'
  | 'resolveTarget'
  | 'deliverText'
  | 'appendAndEmitHumanMessage'
  | 'prepareHumanAttachments'
> {
  const isTerminalSleeping = (
    address: string,
    snap = base.herdr.client.getSnapshot(),
  ): boolean =>
    Boolean(
      base.sleepPolicy.isTerminalSleeping(address) || snap.sleeping?.[address],
    )

  const resolveTarget: ProjectContext['resolveTarget'] = async (
    slug,
    target,
    opts,
  ) => {
    let project: ProjectRecord
    let thread: ProjectThreadRef | null = null
    if (target === 'channel') {
      project = await requireProject(base.store, slug, {
        allowArchived: opts?.allowArchived,
        rpcError: true,
      })
    } else {
      const found = await requireProjectThread(base.store, slug, target, {
        allowArchived: opts?.allowArchived ?? false,
        rpcError: true,
      })
      project = found.project
      thread = found.thread
    }
    const terminalAddress =
      target === 'channel'
        ? (project.mainTerminalAddress ?? null)
        : thread!.terminalAddress || null
    const snap = base.herdr.client.getSnapshot()
    const terminal = terminalAddress
      ? (snap.terminals.find((t) => t.address === terminalAddress) ?? null)
      : null
    const isSleeping = Boolean(
      terminalAddress && isTerminalSleeping(terminalAddress, snap),
    )
    return {
      project,
      thread,
      wakeTarget: toProjectWakeTarget(target),
      terminalAddress,
      terminal,
      isSleeping,
      isLiveAwake: Boolean(terminal?.state === 'live' && !isSleeping),
      sessionThreadId:
        target === 'channel'
          ? terminal?.labels[PROJECT_THREAD_LABEL_KEY]?.trim() || 'main'
          : target,
    }
  }

  return {
    isTerminalSleeping,
    resolveTarget,
    deliverText: (input) => deliverViaProjectHerdrHost(base.herdr, input),
    async appendAndEmitHumanMessage(slug, target, content, opts) {
      const ctx = await resolveTarget(slug, target)
      const message = await base.channelStore.appendMessage(ctx.project.slug, {
        target,
        author: { kind: 'human' },
        content,
        quotedMessageId: opts?.quoteMessageId,
        attachedOutputs: opts?.attachedOutputs,
      })
      base.emit({
        type: 'project_message_appended',
        projectSlug: ctx.project.slug,
        target,
        message,
      })
      return { project: ctx.project, message }
    },
    async prepareHumanAttachments(slug, target, content, opts) {
      const { attachments, attachedOutputs } = opts ?? {}
      if (!attachments?.length) {
        return { attachedOutputs, wakeContent: content }
      }
      if (!base.herdr.client.put) {
        throw new Error(
          'Cannot upload project message attachments: herdrClient.put is unavailable.',
        )
      }
      const normalized = attachments.map((att) => {
        const name = att.name.trim()
        if (!name) throw new Error('Attachment name cannot be empty.')
        return name === att.name ? att : { ...att, name }
      })
      const ctx = await resolveTarget(slug, target)
      const nextOutputs: ProjectAttachedOutput[] = attachedOutputs
        ? [...attachedOutputs]
        : []
      if (ctx.isLiveAwake && ctx.terminalAddress) {
        const { paths, uploads } = await uploadProjectAttachments(
          base.herdr,
          ctx.terminalAddress,
          normalized,
        )
        for (const u of uploads) {
          nextOutputs.push({ kind: 'file', label: u.label, pathOrUrl: u.path })
        }
        return {
          attachedOutputs: nextOutputs,
          wakeContent: content.trim()
            ? `${content}\n\nattached_files:\n${paths.join('\n')}`
            : `attached_files:\n${paths.join('\n')}`,
        }
      }
      for (const att of normalized) {
        nextOutputs.push({
          kind: 'file',
          label: att.name,
          pathOrUrl: att.name,
        })
      }
      return {
        attachedOutputs: nextOutputs,
        wakeContent: content,
        deferredAttachments: normalized,
      }
    },
  }
}

export function formatTerminalExitDetail(term: {
  exit_code: number | null
  signal: number | string | null
  reason: string | null
}): string {
  if (term.exit_code !== null) return `exit code ${term.exit_code}`
  if (term.signal) return `signal ${term.signal}`
  return term.reason?.trim() || 'process exited'
}
