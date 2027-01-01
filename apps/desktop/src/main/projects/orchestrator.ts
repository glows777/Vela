/**
 * ProjectRuntime thread lifecycle & approval orchestrator (Projects v3):
 * dual-mode thread launch (`proposeThreads`, `startProposedThread`,
 * `dismissProposedThread`, `startAllProposedThreads`, `spawnThread`,
 * `resolveThread`, `reopenThread`) plus `ProjectApprovalLockManager`.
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
import type {
  ManagedTerminalLifecycle,
  TerminalLifecycleEvent,
} from '../herdr/terminal-lifecycle/index.ts'
import {
  computeApprovalFingerprint,
  type ProjectApprovalAdapter,
  ProjectApprovalLockManager,
  ProjectConflictError,
} from './approval-lock.ts'
import type {
  LaunchWorkerThreadInput,
  LaunchWorkerThreadResult,
  ProjectHerdrClient,
  ProjectLauncher,
} from './launcher.ts'
import { mergeProjectEngineTarget } from './launcher-argv.ts'
import type { ProjectSleepPolicy } from './sleep-policy.ts'
import type { ProjectStore } from './store.ts'
import { assertNonEmptyString } from './store-schemas.ts'
import {
  mutateProjectThreadById,
  requireProject,
  requireProjectThread,
} from './thread-status.ts'

export {
  computeApprovalFingerprint,
  type ProjectApprovalAdapter,
  ProjectConflictError,
}

export type ProposeThreadItemInput = {
  id?: string
  title: string
  description?: string
  prompt?: string
  quoteMessageId?: string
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
  quoteMessageId?: string
}

export type StartProposedThreadOverrides = {
  repoId?: string
  branchName?: string
  baseRef?: string
  engineOverride?: Partial<ProjectEngineTarget>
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
  | { type: 'thread_launched'; result: LaunchWorkerThreadResult }
  | { type: 'proposal_created'; proposal: ProjectThreadProposal }
  | { type: 'proposal_updated'; proposal: ProjectThreadProposal }
  | { type: 'thread_resolved'; projectSlug: string; thread: ProjectThreadRef }
  | { type: 'thread_reopened'; projectSlug: string; thread: ProjectThreadRef }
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
  idGenerator?: () => string
  now?: () => number
  onProposalCreated?: (info: {
    projectSlug: string
    proposal: ProjectThreadProposal
  }) => Promise<void> | void
  onProposedThreadStarted?: (info: {
    projectSlug: string
    proposal: ProjectThreadProposal
    item: ProjectThreadProposalItem
    launched: LaunchWorkerThreadResult
  }) => Promise<void> | void
  onThreadResolved?: (info: {
    projectSlug: string
    thread: ProjectThreadRef
    previousStatus: ProjectThreadStatus
  }) => Promise<void> | void
  onEvent?: (event: ProjectOrchestratorEvent) => void
  onError?: (error: Error) => void
}

const isActionable = (s: ProjectThreadProposalItem['status']) =>
  s === 'pending' || s === 'failed'

function deriveProposalStatus(
  items: readonly ProjectThreadProposalItem[],
): ProjectThreadProposal['status'] {
  if (items.some((i) => i.status === 'pending')) return 'pending'
  if (items.some((i) => i.status === 'started' || i.status === 'failed')) {
    return 'resolved'
  }
  return 'dismissed'
}

export class ProjectOrchestrator {
  private readonly approvalLock: ProjectApprovalLockManager
  private readonly idGenerator: () => string
  private readonly now: () => number
  private readonly launchingProposalItems = new Set<string>()

  constructor(private readonly opts: ProjectOrchestratorOptions) {
    this.idGenerator =
      opts.idGenerator ?? (() => randomUUID().replaceAll('-', '').slice(0, 12))
    this.now = opts.now ?? Date.now
    this.approvalLock = new ProjectApprovalLockManager({
      store: opts.store,
      herdrClient: opts.herdrClient,
      transcriptService: opts.transcriptService,
      approval: opts.approval,
      onResolved: (info) =>
        opts.onEvent?.({ type: 'approval_resolved', ...info }),
    })
  }

  async dispose(): Promise<void> {
    this.approvalLock.clearAll()
    this.launchingProposalItems.clear()
  }

  clearProject(slug: string): void {
    this.approvalLock.clearProject(slug)
  }

  observeSnapshot(snapshot: HerdrSnapshot): void {
    if (snapshot.connection !== 'connected') return
    const liveBlocked = new Set<string>()
    for (const term of snapshot.terminals) {
      if (
        term.labels[PROJECT_LABEL_KEY]?.trim() &&
        term.state === 'live' &&
        term.status?.state === 'blocked'
      ) {
        liveBlocked.add(term.address)
      }
    }
    this.approvalLock.syncBlockedTerminals(liveBlocked)
  }

  syncApprovalLocksFromLifecycle(
    lifecycle: Pick<ManagedTerminalLifecycle, 'listByPhase'>,
  ): void {
    const liveBlocked = new Set<string>()
    for (const rec of lifecycle.listByPhase('awaiting_approval')) {
      if (rec.ownership) liveBlocked.add(rec.address)
    }
    this.approvalLock.syncBlockedTerminals(liveBlocked)
  }

  observeLifecycleEvent(
    event: TerminalLifecycleEvent,
    lifecycle: Pick<ManagedTerminalLifecycle, 'listByPhase'>,
  ): void {
    if (
      (event.type === 'phase_changed' &&
        (event.phase === 'awaiting_approval' ||
          event.previousPhase === 'awaiting_approval')) ||
      (event.type === 'terminal_appeared' &&
        event.record.phase === 'awaiting_approval') ||
      event.type === 'terminal_removed' ||
      event.type === 'terminal_migrated' ||
      (event.type === 'snapshot_reconciled' &&
        event.snapshot.connection === 'connected')
    ) {
      this.syncApprovalLocksFromLifecycle(lifecycle)
    }
  }

  async listProposals(slug: string, options?: { pendingOnly?: boolean }) {
    const all = await this.opts.store.listProposals(slug)
    return options?.pendingOnly
      ? all.filter((p) => p.status === 'pending')
      : all
  }

  private claimProposalLocks(
    slug: string,
    proposalId: string,
    itemIds: readonly string[],
  ): () => void {
    const claimed: string[] = []
    for (const id of itemIds) {
      const key = `${slug}:${proposalId}:${id}`
      if (this.launchingProposalItems.has(key)) {
        for (const k of claimed) this.launchingProposalItems.delete(k)
        throw new ProjectConflictError({
          code: 'proposal_conflict',
          reason: 'proposal_item_already_launching',
          projectSlug: slug,
          message: `Proposal item "${id}" in "${proposalId}" is already launching.`,
        })
      }
      this.launchingProposalItems.add(key)
      claimed.push(key)
    }
    return () => {
      for (const k of claimed) this.launchingProposalItems.delete(k)
    }
  }

  private assertNotLaunching(
    slug: string,
    proposalId: string,
    itemId?: string,
  ): void {
    const prefix = `${slug}:${proposalId}:`
    const conflict =
      itemId !== undefined
        ? this.launchingProposalItems.has(`${prefix}${itemId}`)
        : [...this.launchingProposalItems].some((k) => k.startsWith(prefix))
    if (!conflict) return
    throw new ProjectConflictError({
      code: 'proposal_conflict',
      reason: 'proposal_item_already_launching',
      projectSlug: slug,
      message:
        itemId !== undefined
          ? `Proposal item "${itemId}" in "${proposalId}" is currently launching and cannot be dismissed.`
          : `Proposal "${proposalId}" has an item currently launching and cannot be dismissed.`,
    })
  }

  private async requireProposal(
    slug: string,
    proposalId: string,
  ): Promise<ProjectThreadProposal> {
    const proposal = (await this.opts.store.listProposals(slug)).find(
      (p) => p.id === proposalId,
    )
    if (!proposal) {
      throw new Error(
        `Proposal "${proposalId}" does not exist in project "${slug}".`,
      )
    }
    return proposal
  }

  async proposeThreads(
    slug: string,
    proposals: readonly ProposeThreadItemInput[],
    options: ProposeThreadsOptions = {},
  ): Promise<ProjectThreadProposal> {
    const project = await requireProject(this.opts.store, slug, {
      action: 'proposing threads',
    })
    if (!Array.isArray(proposals) || proposals.length === 0) {
      throw new Error('proposeThreads requires at least one thread proposal.')
    }
    const usedIds = new Set<string>()
    const items: ProjectThreadProposalItem[] = proposals.map((r) => {
      const title = assertNonEmptyString(r.title, 'proposal item title')
      const id = r.id?.trim() || `pitem_${this.idGenerator()}`
      if (usedIds.has(id))
        throw new Error(`Duplicate proposal item id "${id}".`)
      usedIds.add(id)
      const trim = (s?: string) => s?.trim() || undefined
      const qid = trim(r.quoteMessageId) ?? trim(options.quoteMessageId)
      const item: ProjectThreadProposalItem = { id, title, status: 'pending' }
      const d = trim(r.description)
      const p = trim(r.prompt)
      const repoId = trim(r.repoId)
      const repoPath = trim(r.repoPath)
      const branch = trim(r.branchName)
      const baseRef = trim(r.baseRef)
      if (d) item.description = d
      if (p) item.prompt = p
      if (qid) item.quoteMessageId = qid
      if (repoId) item.repoId = repoId
      if (repoPath) item.repoPath = repoPath
      if (r.machine !== undefined) item.machine = r.machine
      if (branch) item.branchName = branch
      if (baseRef) item.baseRef = baseRef
      if (r.engine) item.engine = r.engine
      return item
    })
    const ts = this.now()
    const proposal: ProjectThreadProposal = {
      id: `prop_${this.idGenerator()}`,
      projectSlug: project.slug,
      ...(options.summary?.trim() ? { summary: options.summary.trim() } : {}),
      ...(options.createdByThreadId?.trim()
        ? { createdByThreadId: options.createdByThreadId.trim() }
        : {}),
      ...(options.quoteMessageId?.trim()
        ? { quoteMessageId: options.quoteMessageId.trim() }
        : {}),
      status: 'pending',
      items,
      createdAt: ts,
      updatedAt: ts,
    }
    await this.opts.store.mutateProposals(project.slug, (existing) => ({
      next: [...existing, proposal],
      result: undefined,
    }))
    try {
      await this.opts.onProposalCreated?.({
        projectSlug: project.slug,
        proposal,
      })
    } catch (cause) {
      this.opts.onError?.(
        cause instanceof Error ? cause : new Error(String(cause)),
      )
    }
    this.opts.onEvent?.({ type: 'proposal_created', proposal })
    return proposal
  }

  async startProposedThread(
    slug: string,
    proposalId: string,
    itemId: string,
    overrides: StartProposedThreadOverrides = {},
  ): Promise<StartProposedThreadResult> {
    const release = this.claimProposalLocks(slug, proposalId, [itemId])
    try {
      const proposal = await this.requireProposal(slug, proposalId)
      const item = proposal.items.find((i) => i.id === itemId)
      if (!item) {
        throw new Error(
          `Proposal item "${itemId}" does not exist in proposal "${proposalId}".`,
        )
      }
      if (!isActionable(item.status)) {
        throw new ProjectConflictError({
          code: 'proposal_conflict',
          reason: `proposal_item_${item.status}`,
          projectSlug: slug,
          message: `Proposal item "${itemId}" is already "${item.status}".`,
        })
      }
      let launched: LaunchWorkerThreadResult
      try {
        launched = await this.opts.launcher.launchWorkerThread(
          slug,
          this.proposalItemToLaunchInput(proposal, item, overrides),
        )
      } catch (cause) {
        await this.updateProposalItems(slug, proposalId, [
          {
            itemId,
            status: 'failed',
            error: cause instanceof Error ? cause.message : String(cause),
          },
        ])
        throw cause
      }
      this.opts.onEvent?.({ type: 'thread_launched', result: launched })
      const updatedProposal = await this.updateProposalItems(slug, proposalId, [
        { itemId, status: 'started', threadId: launched.thread.id },
      ])
      const updatedItem = updatedProposal.items.find((i) => i.id === itemId)!
      await this.opts.onProposedThreadStarted?.({
        projectSlug: slug,
        proposal: updatedProposal,
        item: updatedItem,
        launched,
      })
      return { proposal: updatedProposal, item: updatedItem, launched }
    } finally {
      release()
    }
  }

  async dismissProposedThread(
    slug: string,
    proposalId: string,
    itemId?: string,
  ): Promise<ProjectThreadProposal> {
    this.assertNotLaunching(slug, proposalId, itemId)
    const ts = this.now()
    return await this.mutateProposalById(
      slug,
      proposalId,
      (cur) => {
        if (itemId !== undefined && !cur.items.some((i) => i.id === itemId)) {
          throw new Error(
            `Proposal item "${itemId}" does not exist in proposal "${proposalId}".`,
          )
        }
        return cur.items.map((item) => {
          if (
            !isActionable(item.status) ||
            (itemId !== undefined && item.id !== itemId)
          ) {
            return item
          }
          this.assertNotLaunching(slug, proposalId, item.id)
          const { error: _e, ...rest } = item
          return { ...rest, status: 'dismissed' as const, dismissedAt: ts }
        })
      },
      ts,
    )
  }

  async startAllProposedThreads(
    slug: string,
    proposalId: string,
    overrides: StartProposedThreadOverrides = {},
  ): Promise<StartAllProposedThreadsResult> {
    const proposal = await this.requireProposal(slug, proposalId)
    const pendingItems = proposal.items.filter((i) => i.status === 'pending')
    if (pendingItems.length === 0) return { proposal, started: [], failed: [] }

    const release = this.claimProposalLocks(
      slug,
      proposalId,
      pendingItems.map((i) => i.id),
    )
    try {
      const fresh = (await this.opts.store.listProposals(slug)).find(
        (p) => p.id === proposalId,
      )
      const launchable = fresh
        ? pendingItems.filter(
            (i) =>
              fresh.items.find((cur) => cur.id === i.id)?.status === 'pending',
          )
        : []
      if (launchable.length === 0) {
        return { proposal: fresh ?? proposal, started: [], failed: [] }
      }
      const outcomes = await Promise.allSettled(
        launchable.map((item) =>
          this.opts.launcher.launchWorkerThread(
            slug,
            this.proposalItemToLaunchInput(fresh ?? proposal, item, overrides),
          ),
        ),
      )
      const started: LaunchWorkerThreadResult[] = []
      const failed: StartAllProposedThreadsResult['failed'] = []
      const patches: Array<
        | { itemId: string; status: 'started'; threadId: string }
        | { itemId: string; status: 'failed'; error: string }
      > = []
      for (let i = 0; i < launchable.length; i++) {
        const item = launchable[i]!
        const outcome = outcomes[i]!
        if (outcome.status === 'fulfilled') {
          started.push(outcome.value)
          this.opts.onEvent?.({
            type: 'thread_launched',
            result: outcome.value,
          })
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
      const updated = await this.updateProposalItems(slug, proposalId, patches)
      for (const launched of started) {
        const item = updated.items.find(
          (i) => i.threadId === launched.thread.id,
        )
        if (item) {
          await this.opts.onProposedThreadStarted?.({
            projectSlug: slug,
            proposal: updated,
            item,
            launched,
          })
        }
      }
      return { proposal: updated, started, failed }
    } finally {
      release()
    }
  }

  async spawnThread(slug: string, input: LaunchWorkerThreadInput) {
    const result = await this.opts.launcher.launchWorkerThread(slug, input)
    this.opts.onEvent?.({ type: 'thread_launched', result })
    return result
  }

  async resolveThread(
    slug: string,
    threadId: string,
  ): Promise<ProjectThreadRef> {
    const ts = this.now()
    let previousStatus!: ProjectThreadStatus
    const resolved = await mutateProjectThreadById(
      this.opts.store,
      slug,
      threadId,
      (cur) => {
        previousStatus = cur.status
        return {
          ...cur,
          status: 'done',
          updatedAt: Math.max(ts, cur.updatedAt + 1),
        }
      },
    )
    this.approvalLock.clearThread(slug, threadId)
    this.opts.sleepPolicy?.touchActivity(resolved.terminalAddress, ts)
    this.opts.onEvent?.({
      type: 'thread_resolved',
      projectSlug: slug,
      thread: resolved,
    })
    await this.opts.onThreadResolved?.({
      projectSlug: slug,
      thread: resolved,
      previousStatus,
    })
    const project = await this.opts.store.getProject(slug)
    if (project?.autoSleepIdleThreads && this.opts.sleepPolicy) {
      try {
        await this.opts.sleepPolicy.sleepThread(slug, threadId, {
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
    const { project } = await requireProjectThread(
      this.opts.store,
      slug,
      threadId,
      { allowArchived: false, action: 'reopening threads' },
    )
    if (this.opts.sleepPolicy) {
      const woken = await this.opts.sleepPolicy.wakeThread(
        project.slug,
        threadId,
      )
      if (!woken.woken) {
        throw new Error(
          `Cannot reopen thread "${threadId}": failed to wake session (${woken.reason}).`,
        )
      }
    }
    const ts = this.now()
    const hasSleep = Boolean(this.opts.sleepPolicy)
    const reopened = await mutateProjectThreadById(
      this.opts.store,
      project.slug,
      threadId,
      (cur) => {
        const next: ProjectThreadRef = {
          ...cur,
          status: cur.status === 'done' ? 'working' : cur.status,
          updatedAt: Math.max(ts, cur.updatedAt + 1),
        }
        if (hasSleep) delete next.worktreeCleanedAt
        return next
      },
    )
    this.opts.sleepPolicy?.touchActivity(reopened.terminalAddress, ts)
    this.opts.onEvent?.({
      type: 'thread_reopened',
      projectSlug: project.slug,
      thread: reopened,
    })
    return reopened
  }

  getThreadApproval: ProjectApprovalLockManager['getThreadApproval'] = (...a) =>
    this.approvalLock.getThreadApproval(...a)
  resolveThreadApproval: ProjectApprovalLockManager['resolveThreadApproval'] = (
    ...a
  ) => this.approvalLock.resolveThreadApproval(...a)

  private proposalItemToLaunchInput(
    proposal: ProjectThreadProposal,
    item: ProjectThreadProposalItem,
    o: StartProposedThreadOverrides,
  ): LaunchWorkerThreadInput {
    const engineOverride = item.engine
      ? mergeProjectEngineTarget(item.engine, o.engineOverride)
      : o.engineOverride
    const rootMessageId =
      item.quoteMessageId?.trim() || proposal.quoteMessageId?.trim()
    const repoId = o.repoId ?? item.repoId
    const branchName = o.branchName ?? item.branchName
    const baseRef = o.baseRef ?? item.baseRef
    return {
      title: item.title,
      origin: 'main_propose',
      proposalId: proposal.id,
      ...(rootMessageId ? { rootMessageId } : {}),
      ...(repoId ? { repoId } : {}),
      ...(item.repoPath ? { repoPath: item.repoPath } : {}),
      ...(item.machine !== undefined ? { machine: item.machine } : {}),
      ...(branchName ? { branchName } : {}),
      ...(baseRef ? { baseRef } : {}),
      ...(engineOverride ? { engineOverride } : {}),
      ...(item.prompt && !rootMessageId && !this.opts.onProposedThreadStarted
        ? { initialPrompt: item.prompt }
        : {}),
      ...(o.runSetupScript !== undefined
        ? { runSetupScript: o.runSetupScript }
        : {}),
      ...(o.bypassPermissions !== undefined
        ? { bypassPermissions: o.bypassPermissions }
        : {}),
    }
  }

  private async mutateProposalById(
    slug: string,
    proposalId: string,
    transformItems: (cur: ProjectThreadProposal) => ProjectThreadProposalItem[],
    ts = this.now(),
  ): Promise<ProjectThreadProposal> {
    const updated = await this.opts.store.mutateProposals(slug, (existing) => {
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
        updatedAt: Math.max(ts, cur.updatedAt + 1),
      }
      const next = [...existing]
      next[idx] = nextProposal
      return { next, result: nextProposal }
    })
    this.opts.onEvent?.({ type: 'proposal_updated', proposal: updated })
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
    const ts = this.now()
    const byId = new Map(patches.map((p) => [p.itemId, p]))
    return await this.mutateProposalById(
      slug,
      proposalId,
      (cur) =>
        cur.items.map((item) => {
          const patch = byId.get(item.id)
          if (!patch) return item
          if (patch.status === 'started') {
            const { error: _e, ...rest } = item
            return {
              ...rest,
              status: 'started' as const,
              threadId: patch.threadId,
              startedAt: ts,
            }
          }
          return { ...item, status: 'failed' as const, error: patch.error }
        }),
      ts,
    )
  }
}
