/**
 * Typed RPC mutation wrappers for Vela Projects v2 (`window.vela.projects.*`).
 * Separated from `projects-store.ts` so every module stays focused and < 550 lines.
 */

import type {
  HerdrApprovalAction,
  HerdrApprovalSnapshot,
} from '../../shared/herdr.ts'
import type {
  P2PApprovalDecision,
  P2PApprovalRequest,
  P2PDeliveryReceipt,
  P2PGrant,
  ProjectEngineId,
  ProjectEngineTarget,
  ProjectRecord,
  ProjectRepo,
  ProjectThreadProposal,
  ProjectThreadRef,
} from '../../shared/projects.ts'
import type {
  ProjectCleanupWorktreeResult,
  ProjectsBridge,
} from '../../shared/projects-bridge.ts'
import { getHerdrBridge } from '../herdr/herdr-store.ts'
import {
  applyProjectsBridgeEvent,
  consumeLocalPendingMainUpdates,
  getProjectsBridge,
  getProjectsStoreSnapshot,
  loadProjectDetail,
  setProjectOverviewOpen,
  sortProjectsV2,
  updateProjectsStoreState,
} from './projects-store.ts'

export type ProjectThreadApprovalView = {
  projectSlug: string
  threadId: string
  terminalAddress: string
  version: number
  promptFingerprint: string
  snapshot: HerdrApprovalSnapshot
}

function requireProjectsBridge(): ProjectsBridge {
  const bridge = getProjectsBridge()
  if (!bridge) throw new Error('Projects runtime is unavailable.')
  return bridge
}

export async function createProjectV2(input: {
  name: string
  repos?: ProjectRepo[]
  goal?: string
}): Promise<ProjectRecord> {
  const bridge = requireProjectsBridge()
  const created = await bridge.createProject({
    name: input.name,
    ...(input.repos && input.repos.length > 0 ? { repos: input.repos } : {}),
    ...(input.goal ? { goal: input.goal } : {}),
  })
  updateProjectsStoreState((prev) => ({
    ...prev,
    projects: sortProjectsV2([
      ...prev.projects.filter((p) => p.slug !== created.slug),
      created,
    ]),
    overviewOpenBySlug: { ...prev.overviewOpenBySlug, [created.slug]: false },
  }))
  void loadProjectDetail(created.slug)
  return created
}

export async function updateProjectV2(
  projectSlug: string,
  patch: Parameters<ProjectsBridge['updateProject']>[0]['patch'],
): Promise<ProjectRecord> {
  const bridge = requireProjectsBridge()
  const updated = await bridge.updateProject({ projectSlug, patch })
  updateProjectsStoreState((prev) => ({
    ...prev,
    projects: sortProjectsV2([
      ...prev.projects.filter((p) => p.slug !== updated.slug),
      updated,
    ]),
    detailsBySlug: prev.detailsBySlug[updated.slug]
      ? {
          ...prev.detailsBySlug,
          [updated.slug]: {
            ...prev.detailsBySlug[updated.slug]!,
            project: updated,
          },
        }
      : prev.detailsBySlug,
  }))
  return updated
}

export async function archiveProjectV2(projectSlug: string): Promise<void> {
  const bridge = requireProjectsBridge()
  await bridge.archiveProject({ projectSlug })
  updateProjectsStoreState((prev) => ({
    ...prev,
    projects: prev.projects.filter((p) => p.slug !== projectSlug),
  }))
}

export async function deleteProjectV2(
  projectSlug: string,
  options?: { cleanupWorktrees?: boolean },
): Promise<boolean> {
  const bridge = requireProjectsBridge()
  const res = await bridge.deleteProject({
    projectSlug,
    ...(options?.cleanupWorktrees !== undefined
      ? { cleanupWorktrees: options.cleanupWorktrees }
      : {}),
  })
  if (res.deleted) {
    updateProjectsStoreState((prev) => {
      const nextDetails = { ...prev.detailsBySlug }
      delete nextDetails[projectSlug]
      return {
        ...prev,
        projects: prev.projects.filter((p) => p.slug !== projectSlug),
        detailsBySlug: nextDetails,
      }
    })
  }
  return res.deleted
}

export async function launchProjectMain(
  projectSlug: string,
  options?: {
    initialPrompt?: string
    engineOverride?: Partial<ProjectEngineTarget>
  },
): Promise<{ terminalAddress: string; threadId: string }> {
  const bridge = requireProjectsBridge()
  const res = (await bridge.launchMain({
    projectSlug,
    ...(options?.initialPrompt ? { initialPrompt: options.initialPrompt } : {}),
    ...(options?.engineOverride
      ? { engineOverride: options.engineOverride }
      : {}),
  })) as { terminal?: { address?: string }; threadId?: string }
  await loadProjectDetail(projectSlug)
  return {
    terminalAddress: res?.terminal?.address ?? '',
    threadId: res?.threadId ?? '',
  }
}

export async function handoffProjectMain(
  projectSlug: string,
  options?: { engine?: ProjectEngineId; reason?: string },
): Promise<void> {
  const bridge = requireProjectsBridge()
  await bridge.handoff({
    projectSlug,
    ...(options?.engine ? { engine: options.engine } : {}),
    ...(options?.reason ? { reason: options.reason } : {}),
  })
  await loadProjectDetail(projectSlug)
}

export async function spawnProjectThread(
  projectSlug: string,
  input: {
    title: string
    initialPrompt?: string
    repoId?: string
    engineOverride?: Partial<ProjectEngineTarget>
  },
): Promise<ProjectThreadRef | null> {
  const bridge = requireProjectsBridge()
  const res = (await bridge.spawn({
    projectSlug,
    title: input.title,
    ...(input.initialPrompt ? { initialPrompt: input.initialPrompt } : {}),
    ...(input.repoId ? { repoId: input.repoId } : {}),
    ...(input.engineOverride ? { engineOverride: input.engineOverride } : {}),
  })) as { thread?: ProjectThreadRef }
  setProjectOverviewOpen(projectSlug, true)
  await loadProjectDetail(projectSlug)
  return res?.thread ?? null
}

export async function startProposedThreadV2(
  projectSlug: string,
  proposalId: string,
  itemId: string,
  overrides?: { notifyMain?: boolean },
): Promise<ProjectThreadRef | null> {
  const bridge = requireProjectsBridge()
  const res = (await bridge.startProposedThread({
    projectSlug,
    proposalId,
    itemId,
    ...(overrides ? { overrides } : {}),
  })) as {
    proposal?: ProjectThreadProposal
    launched?: { thread?: ProjectThreadRef }
  }
  if (res?.proposal) {
    applyProjectsBridgeEvent({
      type: 'proposal_updated',
      proposal: res.proposal,
    })
  }
  setProjectOverviewOpen(projectSlug, true)
  await loadProjectDetail(projectSlug)
  return res?.launched?.thread ?? null
}

export async function startAllProposedThreadsV2(
  projectSlug: string,
  proposalId: string,
  overrides?: { notifyMain?: boolean },
): Promise<{ startedCount: number; failedCount: number }> {
  const bridge = requireProjectsBridge()
  const res = (await bridge.startAllProposedThreads({
    projectSlug,
    proposalId,
    ...(overrides ? { overrides } : {}),
  })) as {
    proposal?: ProjectThreadProposal
    started?: unknown[]
    failed?: unknown[]
  }
  if (res?.proposal) {
    applyProjectsBridgeEvent({
      type: 'proposal_updated',
      proposal: res.proposal,
    })
  }
  setProjectOverviewOpen(projectSlug, true)
  await loadProjectDetail(projectSlug)
  return {
    startedCount: res?.started?.length ?? 0,
    failedCount: res?.failed?.length ?? 0,
  }
}

export type ProjectSyncPendingMainUpdatesResult = {
  projectSlug: string
  syncedCount: number
  delivered: boolean
  mainTerminalAddress: string | null
  reason?: string
}

function currentPendingUpdatesWatermark(projectSlug: string): number {
  const snap = getProjectsStoreSnapshot()
  const current =
    snap.pendingMainUpdatesBySlug[projectSlug] ??
    snap.detailsBySlug[projectSlug]?.pendingMainUpdates ??
    []
  return current.reduce((max, item) => Math.max(max, item.seq), 0)
}

export async function syncPendingMainUpdatesV2(
  projectSlug: string,
): Promise<ProjectSyncPendingMainUpdatesResult> {
  const bridge = requireProjectsBridge()
  const watermark = currentPendingUpdatesWatermark(projectSlug)
  const res = (await bridge.pendingMainUpdates({
    action: 'sync',
    projectSlug,
  })) as ProjectSyncPendingMainUpdatesResult | undefined
  const normalized: ProjectSyncPendingMainUpdatesResult = res ?? {
    projectSlug,
    syncedCount: 0,
    delivered: false,
    mainTerminalAddress: null,
    reason: 'empty_response',
  }
  if (normalized.delivered || normalized.reason === 'no_pending_updates') {
    consumeLocalPendingMainUpdates(projectSlug, watermark)
  }
  return normalized
}

export async function dismissPendingMainUpdatesV2(
  projectSlug: string,
): Promise<{ projectSlug: string; dismissedCount: number }> {
  const bridge = requireProjectsBridge()
  const watermark = currentPendingUpdatesWatermark(projectSlug)
  const res = (await bridge.pendingMainUpdates({
    action: 'dismiss',
    projectSlug,
  })) as { projectSlug?: string; dismissedCount?: number } | undefined
  consumeLocalPendingMainUpdates(projectSlug, watermark)
  return {
    projectSlug: res?.projectSlug ?? projectSlug,
    dismissedCount: res?.dismissedCount ?? 0,
  }
}

export async function dismissProposedThreadV2(
  projectSlug: string,
  proposalId: string,
  itemId?: string,
): Promise<void> {
  const bridge = requireProjectsBridge()
  const updated = (await bridge.dismissProposedThread({
    projectSlug,
    proposalId,
    ...(itemId ? { itemId } : {}),
  })) as ProjectThreadProposal | undefined
  if (updated) {
    applyProjectsBridgeEvent({ type: 'proposal_updated', proposal: updated })
  }
}

export async function resolveProjectThreadV2(
  projectSlug: string,
  threadId: string,
): Promise<ProjectThreadRef | null> {
  const bridge = requireProjectsBridge()
  const resolved = (await bridge.resolve({
    projectSlug,
    threadId,
  })) as ProjectThreadRef | undefined
  if (resolved) {
    applyProjectsBridgeEvent({
      type: 'thread_resolved',
      projectSlug,
      thread: resolved,
    })
  }
  return resolved ?? null
}

export async function reopenProjectThreadV2(
  projectSlug: string,
  threadId: string,
): Promise<ProjectThreadRef | null> {
  const bridge = requireProjectsBridge()
  const reopened = (await bridge.reopen({
    projectSlug,
    threadId,
  })) as ProjectThreadRef | undefined
  if (reopened) {
    applyProjectsBridgeEvent({
      type: 'thread_reopened',
      projectSlug,
      thread: reopened,
    })
  }
  await loadProjectDetail(projectSlug)
  return reopened ?? null
}

export async function cleanupProjectThreadWorktreeV2(
  projectSlug: string,
  threadId: string,
  options?: { deleteBranch?: boolean; force?: boolean },
): Promise<ProjectCleanupWorktreeResult> {
  const bridge = requireProjectsBridge()
  const res = await bridge.cleanupWorktree({
    projectSlug,
    threadId,
    ...(options?.deleteBranch !== undefined
      ? { deleteBranch: options.deleteBranch }
      : {}),
    ...(options?.force ? { force: true } : {}),
  })
  if (res.cleaned) {
    applyProjectsBridgeEvent({
      type: 'thread_worktree_cleaned',
      projectSlug,
      thread: res.thread,
    })
  }
  return res
}

export async function togglePinProjectThreadV2(
  projectSlug: string,
  thread: ProjectThreadRef,
): Promise<void> {
  const nextPinned = !thread.pinned
  const herdr = getHerdrBridge()
  if (herdr?.setPinned) {
    await herdr.setPinned(thread.terminalAddress, nextPinned)
  }
  updateProjectsStoreState((prev) => {
    const cur = prev.detailsBySlug[projectSlug]
    if (!cur) return prev
    return {
      ...prev,
      detailsBySlug: {
        ...prev.detailsBySlug,
        [projectSlug]: {
          ...cur,
          threads: cur.threads.map((item) =>
            item.id === thread.id ? { ...item, pinned: nextPinned } : item,
          ),
        },
      },
    }
  })
}

export async function steerProjectThreadV2(
  projectSlug: string,
  threadId: string,
  text: string,
): Promise<void> {
  const bridge = requireProjectsBridge()
  const res = await bridge.steer({
    projectSlug,
    threadId,
    text,
    wakeIfSleeping: true,
  })
  if (res?.wokeThread) {
    await loadProjectDetail(projectSlug)
  }
}

export async function wakeProjectThreadV2(
  projectSlug: string,
  threadId: string,
): Promise<void> {
  const bridge = requireProjectsBridge()
  const res = (await bridge.wakeThread({ projectSlug, threadId })) as
    | { woken?: boolean; reason?: string }
    | undefined
  if (res?.woken === false) {
    throw new Error(
      res.reason
        ? `Unable to wake thread (${res.reason}).`
        : 'Unable to wake thread.',
    )
  }
  await loadProjectDetail(projectSlug)
}

export async function getProjectThreadApprovalV2(
  projectSlug: string,
  threadId: string,
  probeUnreported = true,
): Promise<ProjectThreadApprovalView | null> {
  const bridge = getProjectsBridge()
  if (!bridge) return null
  const result = (await bridge.getApproval({
    projectSlug,
    threadId,
    probeUnreported,
  })) as ProjectThreadApprovalView | null
  return result ?? null
}

export async function resolveProjectThreadApprovalV2(input: {
  projectSlug: string
  threadId: string
  expectedVersion: number
  promptFingerprint: string
  expectedForegroundPid?: number | null
  expectedTurn?: number
  expectedPromptKey?: string
  action: HerdrApprovalAction
  allowUnreported?: boolean
}): Promise<void> {
  const bridge = requireProjectsBridge()
  await bridge.resolveApproval(input)
}

export async function adoptTerminalIntoProjectV2(input: {
  projectSlug: string
  terminalAddress: string
  title?: string
}): Promise<ProjectThreadRef | null> {
  const bridge = requireProjectsBridge()
  const res = (await bridge.adoptTerminal(input)) as {
    thread?: ProjectThreadRef
  }
  setProjectOverviewOpen(input.projectSlug, true)
  await loadProjectDetail(input.projectSlug)
  return res?.thread ?? null
}

export async function sendP2PMessageV2(input: {
  fromProjectSlug: string
  toProjectSlug: string
  mode: 'notify' | 'ask'
  body: string
}): Promise<P2PDeliveryReceipt> {
  const bridge = requireProjectsBridge()
  const receipt = (await bridge.message({
    action: input.mode,
    fromProjectSlug: input.fromProjectSlug,
    toProjectSlug: input.toProjectSlug,
    body: input.body,
  })) as P2PDeliveryReceipt
  if (receipt.approvalRequest) {
    applyProjectsBridgeEvent({
      type: 'p2p_approval_requested',
      request: receipt.approvalRequest,
    })
  }
  await loadProjectDetail(input.fromProjectSlug)
  return receipt
}

export async function resolveP2PApprovalV2(
  approvalId: string,
  decision: P2PApprovalDecision,
  projectSlug?: string,
): Promise<P2PApprovalRequest | null> {
  const bridge = requireProjectsBridge()
  const res = (await bridge.message({
    action: 'resolveApproval',
    approvalId,
    decision,
  })) as { request?: P2PApprovalRequest; grant?: P2PGrant } | undefined
  if (res?.request) {
    applyProjectsBridgeEvent({
      type: 'p2p_approval_resolved',
      request: res.request,
      ...(res.grant ? { grant: res.grant } : {}),
    })
  }
  if (projectSlug) await loadProjectDetail(projectSlug)
  return res?.request ?? null
}
