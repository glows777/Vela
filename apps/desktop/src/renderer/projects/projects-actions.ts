/**
 * Typed host-aware RPC mutation wrappers for Vela Projects
 * (`window.vela.projects.*`). Every action accepts a composite `ProjectKey`
 * (`<slug>` local, `@<hostId>/<slug>` remote) and forwards `hostId` cleanly.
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
import {
  isLocalProjectHostId,
  type ProjectKey,
  parseBridgeTerminalAddress,
} from '../../shared/remote-hosts.ts'
import { getHerdrBridge } from '../herdr/herdr-store.ts'
import {
  applyProjectsBridgeEvent,
  getProjectsBridge,
  loadProjectDetail,
  normalizeProjectHost,
  projectRecordKey,
  setProjectOverviewOpen,
  sortProjects,
  splitProjectKey,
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

export async function createProject(input: {
  name: string
  repos?: ProjectRepo[]
  goal?: string
  hostId?: string
}): Promise<ProjectRecord> {
  const bridge = requireProjectsBridge()
  const remoteHostId = isLocalProjectHostId(input.hostId)
    ? undefined
    : input.hostId
  const rawCreated = await bridge.createProject({
    name: input.name,
    ...(remoteHostId ? { hostId: remoteHostId } : {}),
    ...(input.repos && input.repos.length > 0 ? { repos: input.repos } : {}),
    ...(input.goal ? { goal: input.goal } : {}),
  })
  const created = normalizeProjectHost(rawCreated, remoteHostId)
  const key = projectRecordKey(created)
  updateProjectsStoreState((prev) => ({
    ...prev,
    projects: sortProjects([
      ...prev.projects.filter((p) => projectRecordKey(p) !== key),
      created,
    ]),
    overviewOpenByKey: { ...prev.overviewOpenByKey, [key]: false },
  }))
  void loadProjectDetail(key)
  return created
}

export async function updateProject(
  projectKey: ProjectKey,
  patch: Parameters<ProjectsBridge['updateProject']>[0]['patch'],
): Promise<ProjectRecord> {
  const bridge = requireProjectsBridge()
  const { hostId, projectSlug, key } = splitProjectKey(projectKey)
  const rawUpdated = await bridge.updateProject({
    projectSlug,
    ...(hostId ? { hostId } : {}),
    patch,
  })
  const updated = normalizeProjectHost(rawUpdated, hostId)
  updateProjectsStoreState((prev) => ({
    ...prev,
    projects: sortProjects([
      ...prev.projects.filter((p) => projectRecordKey(p) !== key),
      updated,
    ]),
    detailsByKey: prev.detailsByKey[key]
      ? {
          ...prev.detailsByKey,
          [key]: {
            ...prev.detailsByKey[key]!,
            project: updated,
          },
        }
      : prev.detailsByKey,
  }))
  return updated
}

export async function archiveProject(projectKey: ProjectKey): Promise<void> {
  const bridge = requireProjectsBridge()
  const { hostId, projectSlug, key } = splitProjectKey(projectKey)
  await bridge.archiveProject({
    projectSlug,
    ...(hostId ? { hostId } : {}),
  })
  updateProjectsStoreState((prev) => ({
    ...prev,
    projects: prev.projects.filter((p) => projectRecordKey(p) !== key),
  }))
}

export async function deleteProject(
  projectKey: ProjectKey,
  options?: { cleanupWorktrees?: boolean },
): Promise<boolean> {
  const bridge = requireProjectsBridge()
  const { projectSlug, key, isRemote } = splitProjectKey(projectKey)
  if (isRemote) {
    throw new Error('Deleting projects is only available on the local host.')
  }
  const res = await bridge.deleteProject({
    projectSlug,
    ...(options?.cleanupWorktrees !== undefined
      ? { cleanupWorktrees: options.cleanupWorktrees }
      : {}),
  })
  if (res.deleted) {
    updateProjectsStoreState((prev) => {
      const nextDetails = { ...prev.detailsByKey }
      delete nextDetails[key]
      return {
        ...prev,
        projects: prev.projects.filter((p) => projectRecordKey(p) !== key),
        detailsByKey: nextDetails,
      }
    })
  }
  return res.deleted
}

export async function launchProjectMain(
  projectKey: ProjectKey,
  options?: {
    initialPrompt?: string
    engineOverride?: Partial<ProjectEngineTarget>
  },
): Promise<{ terminalAddress: string; threadId: string }> {
  const bridge = requireProjectsBridge()
  const { hostId, projectSlug, key } = splitProjectKey(projectKey)
  const res = (await bridge.launchMain({
    projectSlug,
    ...(hostId ? { hostId } : {}),
    ...(options?.initialPrompt ? { initialPrompt: options.initialPrompt } : {}),
    ...(options?.engineOverride
      ? { engineOverride: options.engineOverride }
      : {}),
  })) as { terminal?: { address?: string }; threadId?: string }
  await loadProjectDetail(key)
  return {
    terminalAddress: res?.terminal?.address ?? '',
    threadId: res?.threadId ?? '',
  }
}

export async function handoffProjectMain(
  projectKey: ProjectKey,
  options?: { engine?: ProjectEngineId; reason?: string },
): Promise<void> {
  const bridge = requireProjectsBridge()
  const { hostId, projectSlug, key } = splitProjectKey(projectKey)
  await bridge.handoff({
    projectSlug,
    ...(hostId ? { hostId } : {}),
    ...(options?.engine ? { engine: options.engine } : {}),
    ...(options?.reason ? { reason: options.reason } : {}),
  })
  await loadProjectDetail(key)
}

function applyThreadLaunchedEvent(
  projectSlug: string,
  thread: ProjectThreadRef | undefined,
  hostId?: string,
): void {
  if (!thread) return
  applyProjectsBridgeEvent({
    type: 'thread_launched',
    projectSlug,
    thread,
    ...(hostId ? { hostId } : {}),
  })
}

export async function spawnProjectThread(
  projectKey: ProjectKey,
  input: {
    title: string
    initialPrompt?: string
    repoId?: string
    engineOverride?: Partial<ProjectEngineTarget>
  },
): Promise<ProjectThreadRef | null> {
  const bridge = requireProjectsBridge()
  const { hostId, projectSlug, key } = splitProjectKey(projectKey)
  const res = (await bridge.spawn({
    projectSlug,
    ...(hostId ? { hostId } : {}),
    title: input.title,
    ...(input.initialPrompt ? { initialPrompt: input.initialPrompt } : {}),
    ...(input.repoId ? { repoId: input.repoId } : {}),
    ...(input.engineOverride ? { engineOverride: input.engineOverride } : {}),
  })) as { thread?: ProjectThreadRef }
  applyThreadLaunchedEvent(projectSlug, res?.thread, hostId)
  setProjectOverviewOpen(key, true)
  await loadProjectDetail(key, { force: true })
  return res?.thread ?? null
}

async function finalizeStartedProposalThreads(
  key: ProjectKey,
  projectSlug: string,
  hostId: string | undefined,
  threads: readonly (ProjectThreadRef | undefined)[],
  proposal: ProjectThreadProposal | undefined,
): Promise<void> {
  for (const thread of threads) {
    applyThreadLaunchedEvent(projectSlug, thread, hostId)
  }
  if (proposal) {
    applyProjectsBridgeEvent({
      type: 'proposal_updated',
      proposal,
      ...(hostId ? { hostId } : {}),
    })
  }
  setProjectOverviewOpen(key, true)
  await loadProjectDetail(key, { force: true })
}

export async function startProposedThread(
  projectKey: ProjectKey,
  proposalId: string,
  itemId: string,
): Promise<ProjectThreadRef | null> {
  const bridge = requireProjectsBridge()
  const { hostId, projectSlug, key } = splitProjectKey(projectKey)
  const res = (await bridge.startProposedThread({
    projectSlug,
    ...(hostId ? { hostId } : {}),
    proposalId,
    itemId,
  })) as {
    proposal?: ProjectThreadProposal
    launched?: { thread?: ProjectThreadRef }
  }
  const launchedThread = res?.launched?.thread
  await finalizeStartedProposalThreads(
    key,
    projectSlug,
    hostId,
    [launchedThread],
    res?.proposal,
  )
  return launchedThread ?? null
}

export async function startAllProposedThreads(
  projectKey: ProjectKey,
  proposalId: string,
): Promise<{ startedCount: number; failedCount: number }> {
  const bridge = requireProjectsBridge()
  const { hostId, projectSlug, key } = splitProjectKey(projectKey)
  const res = (await bridge.startAllProposedThreads({
    projectSlug,
    ...(hostId ? { hostId } : {}),
    proposalId,
  })) as {
    proposal?: ProjectThreadProposal
    started?: Array<{ thread?: ProjectThreadRef }>
    failed?: unknown[]
  }
  await finalizeStartedProposalThreads(
    key,
    projectSlug,
    hostId,
    (res?.started ?? []).map((launched) => launched?.thread),
    res?.proposal,
  )
  return {
    startedCount: res?.started?.length ?? 0,
    failedCount: res?.failed?.length ?? 0,
  }
}

export async function dismissProposedThread(
  projectKey: ProjectKey,
  proposalId: string,
  itemId?: string,
): Promise<void> {
  const bridge = requireProjectsBridge()
  const { hostId, projectSlug } = splitProjectKey(projectKey)
  const updated = (await bridge.dismissProposedThread({
    projectSlug,
    ...(hostId ? { hostId } : {}),
    proposalId,
    ...(itemId ? { itemId } : {}),
  })) as ProjectThreadProposal | undefined
  if (updated) {
    applyProjectsBridgeEvent({
      type: 'proposal_updated',
      proposal: updated,
      ...(hostId ? { hostId } : {}),
    })
  }
}

export async function resolveProjectThread(
  projectKey: ProjectKey,
  threadId: string,
): Promise<ProjectThreadRef | null> {
  const bridge = requireProjectsBridge()
  const { hostId, projectSlug } = splitProjectKey(projectKey)
  const resolved = (await bridge.resolve({
    projectSlug,
    ...(hostId ? { hostId } : {}),
    threadId,
  })) as ProjectThreadRef | undefined
  if (resolved) {
    applyProjectsBridgeEvent({
      type: 'thread_resolved',
      projectSlug,
      thread: resolved,
      ...(hostId ? { hostId } : {}),
    })
  }
  return resolved ?? null
}

export async function reopenProjectThread(
  projectKey: ProjectKey,
  threadId: string,
): Promise<ProjectThreadRef | null> {
  const bridge = requireProjectsBridge()
  const { hostId, projectSlug, key } = splitProjectKey(projectKey)
  const reopened = (await bridge.reopen({
    projectSlug,
    ...(hostId ? { hostId } : {}),
    threadId,
  })) as ProjectThreadRef | undefined
  if (reopened) {
    applyProjectsBridgeEvent({
      type: 'thread_reopened',
      projectSlug,
      thread: reopened,
      ...(hostId ? { hostId } : {}),
    })
  }
  await loadProjectDetail(key)
  return reopened ?? null
}

export async function cleanupProjectThreadWorktree(
  projectKey: ProjectKey,
  threadId: string,
  options?: { deleteBranch?: boolean; force?: boolean },
): Promise<ProjectCleanupWorktreeResult> {
  const bridge = requireProjectsBridge()
  const { hostId, projectSlug } = splitProjectKey(projectKey)
  const res = await bridge.cleanupWorktree({
    projectSlug,
    ...(hostId ? { hostId } : {}),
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
      ...(hostId ? { hostId } : {}),
    })
  }
  return res
}

export async function togglePinProjectThread(
  projectKey: ProjectKey,
  thread: ProjectThreadRef,
): Promise<void> {
  const nextPinned = !thread.pinned
  const herdr = getHerdrBridge()
  if (herdr?.setPinned) {
    await herdr.setPinned(thread.terminalAddress, nextPinned)
  }
  const { key } = splitProjectKey(projectKey)
  updateProjectsStoreState((prev) => {
    const cur = prev.detailsByKey[key]
    if (!cur) return prev
    return {
      ...prev,
      detailsByKey: {
        ...prev.detailsByKey,
        [key]: {
          ...cur,
          threads: cur.threads.map((item) =>
            item.id === thread.id ? { ...item, pinned: nextPinned } : item,
          ),
        },
      },
    }
  })
}

export async function steerProjectThread(
  projectKey: ProjectKey,
  threadId: string,
  text: string,
): Promise<void> {
  const bridge = requireProjectsBridge()
  const { hostId, projectSlug, key } = splitProjectKey(projectKey)
  const res = await bridge.steer({
    projectSlug,
    ...(hostId ? { hostId } : {}),
    threadId,
    text,
    wakeIfSleeping: true,
  })
  if (res?.wokeThread) {
    await loadProjectDetail(key)
  }
}

export async function wakeProjectThread(
  projectKey: ProjectKey,
  threadId: string,
): Promise<void> {
  const bridge = requireProjectsBridge()
  const { hostId, projectSlug, key } = splitProjectKey(projectKey)
  const res = (await bridge.wakeThread({
    projectSlug,
    ...(hostId ? { hostId } : {}),
    threadId,
  })) as { woken?: boolean; reason?: string } | undefined
  if (res?.woken === false) {
    throw new Error(
      res.reason
        ? `Unable to wake thread (${res.reason}).`
        : 'Unable to wake thread.',
    )
  }
  await loadProjectDetail(key)
}

export async function getProjectThreadApproval(
  projectKey: ProjectKey,
  threadId: string,
  probeUnreported = true,
): Promise<ProjectThreadApprovalView | null> {
  const bridge = getProjectsBridge()
  if (!bridge) return null
  const { hostId, projectSlug } = splitProjectKey(projectKey)
  const result = (await bridge.getApproval({
    projectSlug,
    ...(hostId ? { hostId } : {}),
    threadId,
    probeUnreported,
  })) as ProjectThreadApprovalView | null
  return result ?? null
}

export async function resolveProjectThreadApproval(input: {
  projectSlug: ProjectKey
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
  const { hostId, projectSlug } = splitProjectKey(input.projectSlug)
  await bridge.resolveApproval({
    ...input,
    projectSlug,
    ...(hostId ? { hostId } : {}),
  })
}

export async function adoptTerminalIntoProject(input: {
  projectSlug: ProjectKey
  terminalAddress: string
  title?: string
}): Promise<ProjectThreadRef | null> {
  const bridge = requireProjectsBridge()
  const { hostId, projectSlug, key } = splitProjectKey(input.projectSlug)
  const terminalHostId = parseBridgeTerminalAddress(
    input.terminalAddress,
  )?.hostId
  if ((hostId ?? undefined) !== (terminalHostId ?? undefined)) {
    throw new Error(
      'Cross-host terminal adoption is not supported: terminal and project must belong to the same host.',
    )
  }
  const res = (await bridge.adoptTerminal({
    ...input,
    projectSlug,
    ...(hostId ? { hostId } : {}),
  })) as {
    thread?: ProjectThreadRef
  }
  setProjectOverviewOpen(key, true)
  await loadProjectDetail(key)
  return res?.thread ?? null
}

export async function sendP2PMessage(input: {
  fromProjectSlug: ProjectKey
  toProjectSlug: ProjectKey
  mode: 'notify' | 'ask'
  body: string
}): Promise<P2PDeliveryReceipt> {
  const bridge = requireProjectsBridge()
  const from = splitProjectKey(input.fromProjectSlug)
  const to = splitProjectKey(input.toProjectSlug)
  if ((from.hostId ?? undefined) !== (to.hostId ?? undefined)) {
    throw new Error(
      'Cross-host P2P messaging is not supported: both projects must belong to the same host.',
    )
  }
  const receipt = (await bridge.message({
    action: input.mode,
    fromProjectSlug: from.projectSlug,
    toProjectSlug: to.projectSlug,
    body: input.body,
    ...(from.hostId ? { hostId: from.hostId } : {}),
  })) as P2PDeliveryReceipt
  if (receipt.approvalRequest) {
    applyProjectsBridgeEvent({
      type: 'p2p_approval_requested',
      request: receipt.approvalRequest,
      ...(from.hostId ? { hostId: from.hostId } : {}),
    })
  }
  await loadProjectDetail(from.key)
  return receipt
}

export async function resolveP2PApproval(
  approvalId: string,
  decision: P2PApprovalDecision,
  projectKey?: ProjectKey,
): Promise<P2PApprovalRequest | null> {
  const bridge = requireProjectsBridge()
  const parsed = projectKey ? splitProjectKey(projectKey) : null
  const hostId = parsed?.hostId
  const res = (await bridge.message({
    action: 'resolveApproval',
    approvalId,
    decision,
    ...(hostId ? { hostId } : {}),
  })) as { request?: P2PApprovalRequest; grant?: P2PGrant } | undefined
  if (res?.request) {
    applyProjectsBridgeEvent({
      type: 'p2p_approval_resolved',
      request: res.request,
      ...(res.grant ? { grant: res.grant } : {}),
      ...(hostId ? { hostId } : {}),
    })
  }
  if (parsed) await loadProjectDetail(parsed.key)
  return res?.request ?? null
}
