/**
 * ProjectRuntime orchestration state machine (Wave 3.5 Slice C2):
 *
 * - Dual-mode launch: `proposeThreads` / `startProposedThread` / `dismissProposedThread` /
 *   parallel `startAllProposedThreads` + immediate `spawnThread` + `resolveThread`
 * - Delegates all-state Main wake-ups (`waiting_human`, `completed`, `failed`, routines)
 *   with Head 1/3 + Tail 2/3 truncation & 8s batching to `ProjectWakeBatcher`
 * - Delegates unified `Ask 409` optimistic-locked approvals to `ProjectApprovalLockManager`
 */

import { randomUUID } from 'node:crypto'
import type { Message } from '../../shared/bridge-messages.ts'
import type { HerdrSnapshot, HerdrTranscriptState } from '../../shared/herdr.ts'
import {
  PROJECT_LABEL_KEY,
  type ProjectEngineTarget,
  type ProjectThreadProposal,
  type ProjectThreadProposalItem,
  type ProjectThreadRef,
  type ProjectThreadStatus,
} from '../../shared/projects.ts'
import {
  computeApprovalFingerprint,
  type ProjectApprovalAdapter,
  ProjectApprovalLockManager,
  ProjectConflictError,
  type ProjectThreadApproval,
  type ResolveThreadApprovalInput,
  type ResolveThreadApprovalResult,
} from './approval-lock.ts'
import type { ProjectHandoffService } from './handoff.ts'
import type {
  LaunchWorkerThreadInput,
  LaunchWorkerThreadResult,
  ProjectHerdrClient,
  ProjectLauncher,
} from './launcher.ts'
import { mergeProjectEngineTarget } from './launcher-argv.ts'
import type { ReconcileWakeEvent } from './reconciler.ts'
import type { ProjectSleepPolicy } from './sleep-policy.ts'
import type { ProjectStore } from './store.ts'
import { assertNonEmptyString } from './store-schemas.ts'
import { mutateProjectThreadById } from './thread-status.ts'
import {
  type MainWakeDispatchResult,
  ProjectWakeBatcher,
  type ProjectWakeBatchItem,
} from './wake-batcher.ts'

export {
  computeApprovalFingerprint,
  type MainWakeDispatchResult,
  type ProjectApprovalAdapter,
  ProjectConflictError,
  type ProjectThreadApproval,
  type ProjectWakeBatchItem,
  type ResolveThreadApprovalInput,
  type ResolveThreadApprovalResult,
}

export type ProposeThreadItemInput = {
  id?: string
  title: string
  prompt?: string
  repoId?: string
  repoPath?: string
  machine?: string | null
  branchName?: string
  baseRef?: string
  engine?: ProjectEngineTarget
}

export type ProposeThreadsOptions = {
  summary?: string
  createdByThreadId?: string
  notifyMain?: boolean
}

export type StartProposedThreadOverrides = {
  repoId?: string
  branchName?: string
  baseRef?: string
  engineOverride?: Partial<ProjectEngineTarget>
  notifyMain?: boolean
  runSetupScript?: boolean
  bypassPermissions?: boolean
}

export type StartProposedThreadResult = {
  proposal: ProjectThreadProposal
  item: ProjectThreadProposalItem
  launched: LaunchWorkerThreadResult
}

export type StartAllProposedThreadsResult = {
  proposal: ProjectThreadProposal
  started: LaunchWorkerThreadResult[]
  failed: Array<{ itemId: string; title: string; error: string }>
}

export type ProjectOrchestratorEvent =
  | { type: 'proposal_created'; proposal: ProjectThreadProposal }
  | { type: 'proposal_updated'; proposal: ProjectThreadProposal }
  | { type: 'thread_resolved'; projectSlug: string; thread: ProjectThreadRef }
  | { type: 'thread_reopened'; projectSlug: string; thread: ProjectThreadRef }
  | { type: 'main_wake_dispatched'; result: MainWakeDispatchResult }
  | {
      type: 'approval_resolved'
      projectSlug: string
      threadId: string
      resolvedVersion: number
      promptFingerprint: string
    }

export type ProjectOrchestratorOptions = {
  store: ProjectStore
  launcher: ProjectLauncher
  handoff: ProjectHandoffService
  herdrClient: ProjectHerdrClient
  transcriptService?: {
    getTranscript(
      address: string,
      watch?: boolean,
      fresh?: boolean,
    ): Promise<HerdrTranscriptState<Message>>
  }
  approval?: ProjectApprovalAdapter | null
  sleepPolicy?: ProjectSleepPolicy | null
  wakeBatchWindowMs?: number
  wakeExcerptMaxChars?: number
  wakeSendRetryDelaysMs?: readonly number[]
  wakeRequeueDelayMs?: number
  wakeMaxRequeueAttempts?: number
  idGenerator?: () => string
  now?: () => number
  onThreadResolved?: (info: {
    projectSlug: string
    thread: ProjectThreadRef
    previousStatus: ProjectThreadStatus
    wasArmed: boolean
    skipPendingUpdate?: boolean
  }) => Promise<void> | void
  onEvent?: (event: ProjectOrchestratorEvent) => void
  onError?: (error: Error) => void
}

function deriveProposalStatus(
  items: readonly ProjectThreadProposalItem[],
): ProjectThreadProposal['status'] {
  if (items.some((item) => item.status === 'pending')) return 'pending'
  if (
    items.some((item) => item.status === 'started' || item.status === 'failed')
  ) {
    return 'resolved'
  }
  return 'dismissed'
}

export class ProjectOrchestrator {
  private readonly store: ProjectStore
  private readonly launcher: ProjectLauncher
  private readonly handoff: ProjectHandoffService
  private readonly sleepPolicy: ProjectSleepPolicy | null
  private readonly approvalLock: ProjectApprovalLockManager
  private readonly wakeBatcher: ProjectWakeBatcher
  private readonly idGenerator: () => string
  private readonly now: () => number
  private readonly onThreadResolved?: ProjectOrchestratorOptions['onThreadResolved']
  private readonly onEvent?: (event: ProjectOrchestratorEvent) => void
  private readonly launchingProposalItems = new Set<string>()

  constructor(options: ProjectOrchestratorOptions) {
    this.store = options.store
    this.launcher = options.launcher
    this.handoff = options.handoff
    this.sleepPolicy = options.sleepPolicy ?? null
    this.idGenerator =
      options.idGenerator ??
      (() => randomUUID().replaceAll('-', '').slice(0, 12))
    this.now = options.now ?? Date.now
    this.onThreadResolved = options.onThreadResolved
    this.onEvent = options.onEvent

    this.approvalLock = new ProjectApprovalLockManager({
      store: options.store,
      herdrClient: options.herdrClient,
      transcriptService: options.transcriptService,
      approval: options.approval,
      onResolved: (info) =>
        this.onEvent?.({ type: 'approval_resolved', ...info }),
    })

    this.wakeBatcher = new ProjectWakeBatcher({
      store: options.store,
      handoff: options.handoff,
      herdrClient: options.herdrClient,
      approvalLock: this.approvalLock,
      transcriptService: options.transcriptService,
      sleepPolicy: options.sleepPolicy,
      wakeBatchWindowMs: options.wakeBatchWindowMs,
      wakeExcerptMaxChars: options.wakeExcerptMaxChars,
      sendRetryDelaysMs: options.wakeSendRetryDelaysMs,
      requeueDelayMs: options.wakeRequeueDelayMs,
      maxRequeueAttempts: options.wakeMaxRequeueAttempts,
      onDispatched: (result) =>
        this.onEvent?.({ type: 'main_wake_dispatched', result }),
      onError: options.onError,
    })
  }

  async dispose(): Promise<void> {
    await this.wakeBatcher.dispose()
    this.approvalLock.clearAll()
    this.launchingProposalItems.clear()
  }

  /** Syncs approval locks & triggers deferred offline wake batches when live snapshots arrive. */
  observeSnapshot(snapshot: HerdrSnapshot): void {
    this.wakeBatcher.observeSnapshot(snapshot)
    if (snapshot.connection !== 'connected') return
    const liveBlocked = new Set<string>()
    for (const term of snapshot.terminals) {
      if (!term.labels[PROJECT_LABEL_KEY]?.trim()) continue
      if (term.state === 'live' && term.status?.state === 'blocked') {
        liveBlocked.add(term.address)
      }
    }
    this.approvalLock.syncBlockedTerminals(liveBlocked)
  }

  async listProposals(
    slug: string,
    options?: { pendingOnly?: boolean },
  ): Promise<ProjectThreadProposal[]> {
    const all = await this.store.listProposals(slug)
    return options?.pendingOnly
      ? all.filter((proposal) => proposal.status === 'pending')
      : all
  }

  async proposeThreads(
    slug: string,
    proposals: readonly ProposeThreadItemInput[],
    options: ProposeThreadsOptions = {},
  ): Promise<ProjectThreadProposal> {
    const project = await this.store.getProject(slug)
    if (!project) throw new Error(`Project "${slug}" does not exist.`)
    if (project.archived) {
      throw new Error(
        `Project "${project.slug}" is archived. Unarchive it before proposing threads.`,
      )
    }
    if (!Array.isArray(proposals) || proposals.length === 0) {
      throw new Error('proposeThreads requires at least one thread proposal.')
    }

    const usedIds = new Set<string>()
    const items: ProjectThreadProposalItem[] = proposals.map((raw) => {
      const title = assertNonEmptyString(raw.title, 'proposal item title')
      const id = raw.id?.trim() || `pitem_${this.idGenerator()}`
      if (usedIds.has(id)) {
        throw new Error(`Duplicate proposal item id "${id}".`)
      }
      usedIds.add(id)
      return {
        id,
        title,
        ...(raw.prompt?.trim() ? { prompt: raw.prompt.trim() } : {}),
        ...(raw.repoId?.trim() ? { repoId: raw.repoId.trim() } : {}),
        ...(raw.repoPath?.trim() ? { repoPath: raw.repoPath.trim() } : {}),
        ...(raw.machine !== undefined ? { machine: raw.machine } : {}),
        ...(raw.branchName?.trim()
          ? { branchName: raw.branchName.trim() }
          : {}),
        ...(raw.baseRef?.trim() ? { baseRef: raw.baseRef.trim() } : {}),
        ...(raw.engine ? { engine: raw.engine } : {}),
        status: 'pending',
      }
    })

    const timestamp = this.now()
    const proposal: ProjectThreadProposal = {
      id: `prop_${this.idGenerator()}`,
      projectSlug: project.slug,
      ...(options.summary?.trim() ? { summary: options.summary.trim() } : {}),
      ...(options.createdByThreadId?.trim()
        ? { createdByThreadId: options.createdByThreadId.trim() }
        : {}),
      notifyMain: options.notifyMain === true,
      status: 'pending',
      items,
      createdAt: timestamp,
      updatedAt: timestamp,
    }

    await this.store.mutateProposals(project.slug, (existing) => ({
      next: [...existing, proposal],
      result: undefined,
    }))
    await this.handoff.syncActiveWork(project.slug)
    this.onEvent?.({ type: 'proposal_created', proposal })
    return proposal
  }

  async startProposedThread(
    slug: string,
    proposalId: string,
    itemId: string,
    overrides: StartProposedThreadOverrides = {},
  ): Promise<StartProposedThreadResult> {
    const lockKey = `${slug}:${proposalId}:${itemId}`
    if (this.launchingProposalItems.has(lockKey)) {
      throw new ProjectConflictError({
        code: 'proposal_conflict',
        reason: 'proposal_item_already_launching',
        projectSlug: slug,
        message: `Proposal item "${itemId}" in "${proposalId}" is already launching.`,
      })
    }
    this.launchingProposalItems.add(lockKey)

    try {
      const proposal = (await this.store.listProposals(slug)).find(
        (p) => p.id === proposalId,
      )
      if (!proposal) {
        throw new Error(
          `Proposal "${proposalId}" does not exist in project "${slug}".`,
        )
      }
      const item = proposal.items.find((i) => i.id === itemId)
      if (!item) {
        throw new Error(
          `Proposal item "${itemId}" does not exist in proposal "${proposalId}".`,
        )
      }
      if (item.status !== 'pending') {
        throw new ProjectConflictError({
          code: 'proposal_conflict',
          reason: `proposal_item_${item.status}`,
          projectSlug: slug,
          message: `Proposal item "${itemId}" is already "${item.status}".`,
        })
      }

      let launched: LaunchWorkerThreadResult
      try {
        launched = await this.launcher.launchWorkerThread(
          slug,
          this.proposalItemToLaunchInput(proposal, item, overrides),
        )
      } catch (cause) {
        const errMsg = cause instanceof Error ? cause.message : String(cause)
        await this.updateProposalItems(slug, proposalId, [
          { itemId, status: 'failed', error: errMsg },
        ])
        await this.handoff.syncActiveWork(slug).catch(() => {})
        throw cause
      }

      const updatedProposal = await this.updateProposalItems(slug, proposalId, [
        { itemId, status: 'started', threadId: launched.thread.id },
      ])
      await this.handoff.syncActiveWork(slug)
      const updatedItem = updatedProposal.items.find((i) => i.id === itemId)!
      return { proposal: updatedProposal, item: updatedItem, launched }
    } finally {
      this.launchingProposalItems.delete(lockKey)
    }
  }

  async dismissProposedThread(
    slug: string,
    proposalId: string,
    itemId?: string,
  ): Promise<ProjectThreadProposal> {
    if (itemId !== undefined) {
      const lockKey = `${slug}:${proposalId}:${itemId}`
      if (this.launchingProposalItems.has(lockKey)) {
        throw new ProjectConflictError({
          code: 'proposal_conflict',
          reason: 'proposal_item_already_launching',
          projectSlug: slug,
          message: `Proposal item "${itemId}" in "${proposalId}" is currently launching and cannot be dismissed.`,
        })
      }
    } else {
      const prefix = `${slug}:${proposalId}:`
      for (const key of this.launchingProposalItems) {
        if (key.startsWith(prefix)) {
          throw new ProjectConflictError({
            code: 'proposal_conflict',
            reason: 'proposal_item_already_launching',
            projectSlug: slug,
            message: `Proposal "${proposalId}" has an item currently launching and cannot be dismissed.`,
          })
        }
      }
    }

    const timestamp = this.now()
    const updated = await this.mutateProposalById(
      slug,
      proposalId,
      (cur) => {
        if (itemId !== undefined && !cur.items.some((i) => i.id === itemId)) {
          throw new Error(
            `Proposal item "${itemId}" does not exist in proposal "${proposalId}".`,
          )
        }
        for (const item of cur.items) {
          if (item.status !== 'pending') continue
          if (itemId !== undefined && item.id !== itemId) continue
          if (
            this.launchingProposalItems.has(`${slug}:${proposalId}:${item.id}`)
          ) {
            throw new ProjectConflictError({
              code: 'proposal_conflict',
              reason: 'proposal_item_already_launching',
              projectSlug: slug,
              message: `Proposal item "${item.id}" in "${proposalId}" is currently launching and cannot be dismissed.`,
            })
          }
        }
        return cur.items.map((item) => {
          if (item.status !== 'pending') return item
          if (itemId !== undefined && item.id !== itemId) return item
          return {
            ...item,
            status: 'dismissed' as const,
            dismissedAt: timestamp,
          }
        })
      },
      timestamp,
    )
    await this.handoff.syncActiveWork(slug)
    return updated
  }

  async startAllProposedThreads(
    slug: string,
    proposalId: string,
    overrides: StartProposedThreadOverrides = {},
  ): Promise<StartAllProposedThreadsResult> {
    const proposal = (await this.store.listProposals(slug)).find(
      (p) => p.id === proposalId,
    )
    if (!proposal) {
      throw new Error(
        `Proposal "${proposalId}" does not exist in project "${slug}".`,
      )
    }
    const pendingItems = proposal.items.filter(
      (item) => item.status === 'pending',
    )
    if (pendingItems.length === 0) {
      return { proposal, started: [], failed: [] }
    }

    const claimedKeys: string[] = []
    for (const item of pendingItems) {
      const key = `${slug}:${proposalId}:${item.id}`
      if (this.launchingProposalItems.has(key)) {
        for (const k of claimedKeys) this.launchingProposalItems.delete(k)
        throw new ProjectConflictError({
          code: 'proposal_conflict',
          reason: 'proposal_item_already_launching',
          projectSlug: slug,
          message: `Proposal item "${item.id}" in "${proposalId}" is already launching.`,
        })
      }
      this.launchingProposalItems.add(key)
      claimedKeys.push(key)
    }

    try {
      // Re-verify after claiming locks so an item dismissed right before claim is not launched.
      const freshProposal = (await this.store.listProposals(slug)).find(
        (p) => p.id === proposalId,
      )
      const launchableItems = freshProposal
        ? pendingItems.filter(
            (item) =>
              freshProposal.items.find((cur) => cur.id === item.id)?.status ===
              'pending',
          )
        : []
      if (launchableItems.length === 0) {
        return {
          proposal: freshProposal ?? proposal,
          started: [],
          failed: [],
        }
      }

      const outcomes = await Promise.allSettled(
        launchableItems.map((item) =>
          this.launcher.launchWorkerThread(
            slug,
            this.proposalItemToLaunchInput(
              freshProposal ?? proposal,
              item,
              overrides,
            ),
          ),
        ),
      )

      const started: LaunchWorkerThreadResult[] = []
      const failed: StartAllProposedThreadsResult['failed'] = []
      const patches: Array<
        | { itemId: string; status: 'started'; threadId: string }
        | { itemId: string; status: 'failed'; error: string }
      > = []

      for (let i = 0; i < launchableItems.length; i++) {
        const item = launchableItems[i]!
        const outcome = outcomes[i]!
        if (outcome.status === 'fulfilled') {
          started.push(outcome.value)
          patches.push({
            itemId: item.id,
            status: 'started',
            threadId: outcome.value.thread.id,
          })
        } else {
          const error =
            outcome.reason instanceof Error
              ? outcome.reason.message
              : String(outcome.reason)
          failed.push({ itemId: item.id, title: item.title, error })
          patches.push({ itemId: item.id, status: 'failed', error })
        }
      }

      const updatedProposal = await this.updateProposalItems(
        slug,
        proposalId,
        patches,
      )
      await this.handoff.syncActiveWork(slug)
      return { proposal: updatedProposal, started, failed }
    } finally {
      for (const k of claimedKeys) this.launchingProposalItems.delete(k)
    }
  }

  async spawnThread(
    slug: string,
    input: LaunchWorkerThreadInput,
  ): Promise<LaunchWorkerThreadResult> {
    const launched = await this.launcher.launchWorkerThread(slug, input)
    await this.handoff.syncActiveWork(slug)
    return launched
  }

  async resolveThread(
    slug: string,
    threadId: string,
    options?: { skipPendingUpdate?: boolean },
  ): Promise<ProjectThreadRef> {
    const timestamp = this.now()
    const { resolved, previousStatus, wasArmed } =
      await this.store.mutateThreads(slug, (existing) => {
        const idx = existing.findIndex((t) => t.id === threadId)
        if (idx < 0) {
          throw new Error(
            `Thread "${threadId}" does not exist in project "${slug}".`,
          )
        }
        const cur = existing[idx]!
        const nextThread: ProjectThreadRef = {
          ...cur,
          notifyMainOnComplete: false,
          status: 'done',
          updatedAt: Math.max(timestamp, cur.updatedAt + 1),
        }
        const next = [...existing]
        next[idx] = nextThread
        return {
          next,
          result: {
            resolved: nextThread,
            previousStatus: cur.status,
            wasArmed: cur.notifyMainOnComplete === true,
          },
        }
      })

    this.approvalLock.clearThread(slug, threadId)
    this.sleepPolicy?.touchActivity(resolved.terminalAddress, timestamp)
    await this.handoff.syncActiveWork(slug)
    this.onEvent?.({
      type: 'thread_resolved',
      projectSlug: slug,
      thread: resolved,
    })
    await this.onThreadResolved?.({
      projectSlug: slug,
      thread: resolved,
      previousStatus,
      wasArmed,
      skipPendingUpdate: options?.skipPendingUpdate,
    })
    const project = await this.store.getProject(slug)
    if (project?.autoSleepIdleThreads && this.sleepPolicy) {
      try {
        await this.sleepPolicy.sleepThread(slug, threadId, {
          manual: true,
          reclaimZeroPty: true,
        })
      } catch (cause) {
        const detail = cause instanceof Error ? cause.message : String(cause)
        throw new Error(
          `Marked thread "${threadId}" done, but failed to close its terminal: ${detail}`,
          { cause },
        )
      }
    }
    return resolved
  }

  async reopenThread(
    slug: string,
    threadId: string,
  ): Promise<ProjectThreadRef> {
    const project = await this.store.getProject(slug)
    if (!project) throw new Error(`Project "${slug}" does not exist.`)
    if (project.archived) {
      throw new Error(
        `Project "${project.slug}" is archived. Unarchive it before reopening threads.`,
      )
    }
    const existingThread = (await this.store.listThreads(project.slug)).find(
      (t) => t.id === threadId,
    )
    if (!existingThread) {
      throw new Error(
        `Thread "${threadId}" does not exist in project "${project.slug}".`,
      )
    }
    if (this.sleepPolicy) {
      const woken = await this.sleepPolicy.wakeThread(project.slug, threadId)
      if (!woken.woken) {
        throw new Error(
          `Cannot reopen thread "${threadId}": failed to wake session (${woken.reason}).`,
        )
      }
    }
    const timestamp = this.now()
    const wokeViaSleepPolicy = Boolean(this.sleepPolicy)
    const reopened = await mutateProjectThreadById(
      this.store,
      project.slug,
      threadId,
      (cur) => {
        const nextThread: ProjectThreadRef = {
          ...cur,
          status: cur.status === 'done' ? 'working' : cur.status,
          updatedAt: Math.max(timestamp, cur.updatedAt + 1),
        }
        if (wokeViaSleepPolicy) delete nextThread.worktreeCleanedAt
        return nextThread
      },
    )
    this.sleepPolicy?.touchActivity(reopened.terminalAddress, timestamp)
    await this.handoff.syncActiveWork(project.slug)
    this.onEvent?.({
      type: 'thread_reopened',
      projectSlug: project.slug,
      thread: reopened,
    })
    return reopened
  }

  enqueueReconcileWakeEvents(events: readonly ReconcileWakeEvent[]): void {
    this.wakeBatcher.enqueueReconcileWakeEvents(events)
  }

  enqueueRoutineWake(
    input: Parameters<ProjectWakeBatcher['enqueueRoutineWake']>[0],
  ): void {
    this.wakeBatcher.enqueueRoutineWake(input)
  }

  enqueueWakeItems(items: readonly ProjectWakeBatchItem[]): void {
    this.wakeBatcher.enqueueWakeItems(items)
  }

  async dispatchImmediate(
    projectSlug: string,
    items: readonly ProjectWakeBatchItem[],
  ): Promise<MainWakeDispatchResult | null> {
    return await this.wakeBatcher.dispatchImmediate(projectSlug, items)
  }

  async flushPendingWakes(
    projectSlug?: string,
  ): Promise<MainWakeDispatchResult[]> {
    return await this.wakeBatcher.flushPendingWakes(projectSlug)
  }

  async getThreadApproval(
    slug: string,
    threadId: string,
    options?: { probeUnreported?: boolean },
  ): Promise<ProjectThreadApproval | null> {
    return await this.approvalLock.getThreadApproval(slug, threadId, options)
  }

  async resolveThreadApproval(
    slug: string,
    threadId: string,
    input: ResolveThreadApprovalInput,
  ): Promise<ResolveThreadApprovalResult> {
    return await this.approvalLock.resolveThreadApproval(slug, threadId, input)
  }

  private proposalItemToLaunchInput(
    proposal: ProjectThreadProposal,
    item: ProjectThreadProposalItem,
    overrides: StartProposedThreadOverrides,
  ): LaunchWorkerThreadInput {
    const engineOverride = item.engine
      ? mergeProjectEngineTarget(item.engine, overrides.engineOverride)
      : overrides.engineOverride
    const notifyMain = overrides.notifyMain ?? proposal.notifyMain ?? false
    return {
      title: item.title,
      origin: 'main_propose',
      proposalId: proposal.id,
      notifyMain,
      ...((overrides.repoId ?? item.repoId)
        ? { repoId: overrides.repoId ?? item.repoId }
        : {}),
      ...(item.repoPath ? { repoPath: item.repoPath } : {}),
      ...(item.machine !== undefined ? { machine: item.machine } : {}),
      ...((overrides.branchName ?? item.branchName)
        ? { branchName: overrides.branchName ?? item.branchName }
        : {}),
      ...((overrides.baseRef ?? item.baseRef)
        ? { baseRef: overrides.baseRef ?? item.baseRef }
        : {}),
      ...(engineOverride ? { engineOverride } : {}),
      ...(item.prompt ? { initialPrompt: item.prompt } : {}),
      ...(overrides.runSetupScript !== undefined
        ? { runSetupScript: overrides.runSetupScript }
        : {}),
      ...(overrides.bypassPermissions !== undefined
        ? { bypassPermissions: overrides.bypassPermissions }
        : {}),
    }
  }

  private async mutateProposalById(
    slug: string,
    proposalId: string,
    transformItems: (
      current: ProjectThreadProposal,
    ) => ProjectThreadProposalItem[],
    timestamp = this.now(),
  ): Promise<ProjectThreadProposal> {
    const updated = await this.store.mutateProposals(slug, (existing) => {
      const idx = existing.findIndex((p) => p.id === proposalId)
      if (idx < 0) {
        throw new Error(
          `Proposal "${proposalId}" does not exist in project "${slug}".`,
        )
      }
      const cur = existing[idx]!
      const nextItems = transformItems(cur)
      const nextProposal: ProjectThreadProposal = {
        ...cur,
        items: nextItems,
        status: deriveProposalStatus(nextItems),
        updatedAt: Math.max(timestamp, cur.updatedAt + 1),
      }
      const next = [...existing]
      next[idx] = nextProposal
      return { next, result: nextProposal }
    })
    this.onEvent?.({ type: 'proposal_updated', proposal: updated })
    return updated
  }

  private async updateProposalItems(
    slug: string,
    proposalId: string,
    patches: readonly (
      | { itemId: string; status: 'started'; threadId: string }
      | { itemId: string; status: 'failed'; error: string }
    )[],
  ): Promise<ProjectThreadProposal> {
    const timestamp = this.now()
    const patchMap = new Map(patches.map((p) => [p.itemId, p]))
    return await this.mutateProposalById(
      slug,
      proposalId,
      (cur) =>
        cur.items.map((item) => {
          const patch = patchMap.get(item.id)
          if (!patch) return item
          return patch.status === 'started'
            ? {
                ...item,
                status: 'started' as const,
                threadId: patch.threadId,
                startedAt: timestamp,
              }
            : {
                ...item,
                status: 'failed' as const,
                error: patch.error,
              }
        }),
      timestamp,
    )
  }
}
