/**
 * Pure state types, reducers, and thread status/count derivations for the
 * multi-host Projects renderer store (`projects-store.ts`).
 */

import type { HerdrSnapshot, HerdrTerminal } from '../../shared/herdr.ts'
import type { HerdrSidebarStatusMarkKind } from '../../shared/herdr-canonical.ts'
import {
  statusMarkOf,
  terminalProjectionContext,
} from '../../shared/herdr-projectors/terminal-classify.ts'
import type {
  LibraryLinkedFolder,
  P2PApprovalRequest,
  P2PGrant,
  ProjectMessage,
  ProjectNotificationEvent,
  ProjectRecord,
  ProjectThreadProposal,
  ProjectThreadRef,
  ProjectThreadStatus,
  ProjectThreadTodoSummary,
} from '../../shared/projects.ts'
import type {
  ProjectActiveWorkProjection,
  ProjectsBridgeEvent,
} from '../../shared/projects-bridge.ts'
import {
  formatProjectKey,
  isLocalProjectHostId,
  type ProjectKey,
  type RemoteHostId,
} from '../../shared/remote-hosts.ts'
import { projectRecordKey } from './project-key-helpers.ts'
import { getRemoteHostSummary } from './remote-hosts-store.ts'

export type ProjectDetailState = {
  project: ProjectRecord
  instructions: string
  threads: ProjectThreadRef[]
  pendingProposals: ProjectThreadProposal[]
  pendingP2PApprovals: P2PApprovalRequest[]
  pendingDecisions: ProjectMessage[]
  p2pGrants: P2PGrant[]
  todosByThreadId: Record<string, ProjectThreadTodoSummary | null>
  libraryRootPath?: string
  linkedFolders?: LibraryLinkedFolder[]
  activeWork?: ProjectActiveWorkProjection
  activeWorkError?: string
  loadedAt: number
  loading: boolean
  error: string | null
}

export type ProjectsStoreState = {
  available: boolean
  ready: boolean
  loading: boolean
  error: string | null
  projects: ProjectRecord[]
  detailsByKey: Record<ProjectKey, ProjectDetailState>
  detailErrorsByKey: Record<ProjectKey, string>
  hostErrorsByHostId: Record<RemoteHostId, string>
  overviewOpenByKey: Record<ProjectKey, boolean>
  overviewTouchedByKey: Record<ProjectKey, boolean>
  resolvedProposalsByKey: Record<
    ProjectKey,
    Record<string, ProjectThreadProposal>
  >
  resolvedP2PByKey: Record<ProjectKey, Record<string, P2PApprovalRequest>>
  recentNotification: ProjectNotificationEvent | null
}

export const INITIAL_PROJECTS_STORE_STATE: ProjectsStoreState = {
  available: false,
  ready: false,
  loading: false,
  error: null,
  projects: [],
  detailsByKey: {},
  detailErrorsByKey: {},
  hostErrorsByHostId: {},
  overviewOpenByKey: {},
  overviewTouchedByKey: {},
  resolvedProposalsByKey: {},
  resolvedP2PByKey: {},
  recentNotification: null,
}

export function sortProjects(list: readonly ProjectRecord[]): ProjectRecord[] {
  return [...list]
    .filter((item) => !item.archived)
    .sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
      if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt
      return a.name.localeCompare(b.name)
    })
}

export function normalizeProjectHost(
  project: ProjectRecord,
  fallbackHostId?: string,
): ProjectRecord {
  const effectiveHostId = !isLocalProjectHostId(project.hostId)
    ? project.hostId
    : !isLocalProjectHostId(fallbackHostId)
      ? fallbackHostId
      : undefined
  if (!effectiveHostId) return project
  const hostName =
    project.hostName ?? getRemoteHostSummary(effectiveHostId)?.name
  if (project.hostId === effectiveHostId && project.hostName === hostName) {
    return project
  }
  return {
    ...project,
    hostId: effectiveHostId,
    ...(hostName ? { hostName } : {}),
  }
}

export function upsertProjectRecord(
  list: readonly ProjectRecord[],
  record: ProjectRecord,
): ProjectRecord[] {
  const targetKey = projectRecordKey(record)
  return sortProjects([
    ...list.filter((p) => projectRecordKey(p) !== targetKey),
    record,
  ])
}

function upsertThread(
  list: readonly ProjectThreadRef[],
  thread: ProjectThreadRef,
): ProjectThreadRef[] {
  const idx = list.findIndex((item) => item.id === thread.id)
  if (idx < 0) return [thread, ...list]
  const next = list.slice()
  next[idx] = thread
  return next
}

function upsertPendingItem<T extends { id: string; status: string }>(
  list: readonly T[],
  item: T,
): T[] {
  const idx = list.findIndex((entry) => entry.id === item.id)
  if (item.status !== 'pending') {
    return idx < 0 ? list.slice() : list.filter((entry) => entry.id !== item.id)
  }
  if (idx < 0) return [...list, item]
  const next = list.slice()
  next[idx] = item
  return next
}

function patchDetailInMap(
  detailsByKey: Record<ProjectKey, ProjectDetailState>,
  key: ProjectKey,
  updater: (detail: ProjectDetailState) => ProjectDetailState,
): Record<ProjectKey, ProjectDetailState> {
  const cur = detailsByKey[key]
  return cur ? { ...detailsByKey, [key]: updater(cur) } : detailsByKey
}

export function omitKeysMatching<T>(
  record: Record<string, T>,
  predicate: (key: string) => boolean,
): Record<string, T> {
  let changed = false
  const next: Record<string, T> = {}
  for (const [k, v] of Object.entries(record)) {
    if (predicate(k)) changed = true
    else next[k] = v
  }
  return changed ? next : record
}

export function pruneKeysFromState(
  prev: ProjectsStoreState,
  predicate: (key: ProjectKey) => boolean,
): ProjectsStoreState {
  const projects = prev.projects.filter((p) => !predicate(projectRecordKey(p)))
  const detailsByKey = omitKeysMatching(prev.detailsByKey, predicate)
  const detailErrorsByKey = omitKeysMatching(prev.detailErrorsByKey, predicate)
  const overviewOpenByKey = omitKeysMatching(prev.overviewOpenByKey, predicate)
  const overviewTouchedByKey = omitKeysMatching(
    prev.overviewTouchedByKey,
    predicate,
  )
  const resolvedProposalsByKey = omitKeysMatching(
    prev.resolvedProposalsByKey,
    predicate,
  )
  const resolvedP2PByKey = omitKeysMatching(prev.resolvedP2PByKey, predicate)
  if (
    projects.length === prev.projects.length &&
    detailsByKey === prev.detailsByKey &&
    detailErrorsByKey === prev.detailErrorsByKey &&
    overviewOpenByKey === prev.overviewOpenByKey &&
    overviewTouchedByKey === prev.overviewTouchedByKey &&
    resolvedProposalsByKey === prev.resolvedProposalsByKey &&
    resolvedP2PByKey === prev.resolvedP2PByKey
  ) {
    return prev
  }
  return {
    ...prev,
    projects,
    detailsByKey,
    detailErrorsByKey,
    overviewOpenByKey,
    overviewTouchedByKey,
    resolvedProposalsByKey,
    resolvedP2PByKey,
  }
}

export type BridgeEventReduction = {
  update?: (prev: ProjectsStoreState) => ProjectsStoreState
  reloadKeys?: ProjectKey[]
  forwardMessageEvent?: boolean
}

export function reduceProjectsBridgeEvent(
  event: ProjectsBridgeEvent,
): BridgeEventReduction {
  const hostId = isLocalProjectHostId(event.hostId) ? undefined : event.hostId
  switch (event.type) {
    case 'project_created': {
      const created = normalizeProjectHost(event.project, hostId)
      const key = projectRecordKey(created)
      return {
        update: (prev) => ({
          ...prev,
          projects: upsertProjectRecord(prev.projects, created),
          overviewOpenByKey:
            prev.overviewOpenByKey[key] === undefined
              ? { ...prev.overviewOpenByKey, [key]: false }
              : prev.overviewOpenByKey,
        }),
        reloadKeys: [key],
      }
    }
    case 'project_updated': {
      const updated = normalizeProjectHost(event.project, hostId)
      const key = projectRecordKey(updated)
      return {
        update: (prev) => ({
          ...prev,
          projects: upsertProjectRecord(prev.projects, updated),
          detailsByKey: patchDetailInMap(prev.detailsByKey, key, (cur) => ({
            ...cur,
            project: updated,
          })),
        }),
      }
    }
    case 'project_deleted': {
      const key = formatProjectKey(hostId, event.slug)
      return {
        forwardMessageEvent: true,
        update: (prev) =>
          pruneKeysFromState(prev, (candidate) => candidate === key),
      }
    }
    case 'main_launched':
    case 'main_handed_off': {
      const key = formatProjectKey(hostId, event.projectSlug)
      return {
        forwardMessageEvent: true,
        update: (prev) => ({
          ...prev,
          projects: prev.projects.map((p) =>
            projectRecordKey(p) === key
              ? { ...p, mainTerminalAddress: event.terminalAddress }
              : p,
          ),
          detailsByKey: patchDetailInMap(prev.detailsByKey, key, (cur) => ({
            ...cur,
            project: {
              ...cur.project,
              mainTerminalAddress: event.terminalAddress,
            },
          })),
        }),
        reloadKeys: [key],
      }
    }
    case 'thread_launched':
    case 'thread_adopted': {
      const key = formatProjectKey(hostId, event.projectSlug)
      return {
        update: (prev) => ({
          ...prev,
          overviewOpenByKey:
            prev.overviewOpenByKey[key] === true
              ? prev.overviewOpenByKey
              : { ...prev.overviewOpenByKey, [key]: true },
          detailsByKey: patchDetailInMap(prev.detailsByKey, key, (cur) => ({
            ...cur,
            threads: upsertThread(cur.threads, event.thread),
          })),
        }),
      }
    }
    case 'thread_resolved':
    case 'thread_reopened':
    case 'thread_worktree_cleaned': {
      const key = formatProjectKey(hostId, event.projectSlug)
      return {
        ...(event.type === 'thread_resolved'
          ? { forwardMessageEvent: true }
          : {}),
        update: (prev) => {
          const detailsByKey = patchDetailInMap(
            prev.detailsByKey,
            key,
            (cur) => ({
              ...cur,
              threads: upsertThread(cur.threads, event.thread),
            }),
          )
          return detailsByKey === prev.detailsByKey
            ? prev
            : { ...prev, detailsByKey }
        },
      }
    }
    case 'proposal_created':
    case 'proposal_updated': {
      const proposal = event.proposal
      const key = formatProjectKey(hostId, proposal.projectSlug)
      return {
        update: (prev) => ({
          ...prev,
          resolvedProposalsByKey:
            proposal.status === 'pending'
              ? prev.resolvedProposalsByKey
              : {
                  ...prev.resolvedProposalsByKey,
                  [key]: {
                    ...(prev.resolvedProposalsByKey[key] ?? {}),
                    [proposal.id]: proposal,
                  },
                },
          overviewOpenByKey:
            proposal.items.some((item) => item.status === 'started') &&
            !prev.overviewOpenByKey[key]
              ? { ...prev.overviewOpenByKey, [key]: true }
              : prev.overviewOpenByKey,
          detailsByKey: patchDetailInMap(prev.detailsByKey, key, (cur) => ({
            ...cur,
            pendingProposals: upsertPendingItem(cur.pendingProposals, proposal),
          })),
        }),
      }
    }
    case 'p2p_approval_requested':
    case 'p2p_approval_resolved': {
      const req = event.request
      const fromKey = formatProjectKey(hostId, req.fromProjectSlug)
      const toKey = formatProjectKey(hostId, req.toProjectSlug)
      const grant =
        event.type === 'p2p_approval_resolved' ? event.grant : undefined
      const upsertGrant = (grants: P2PGrant[], nextGrant: P2PGrant) => [
        ...grants.filter((g) => g.key !== nextGrant.key),
        nextGrant,
      ]
      return {
        update: (prev) => {
          let detailsByKey = patchDetailInMap(
            prev.detailsByKey,
            fromKey,
            (cur) => ({
              ...cur,
              pendingP2PApprovals: upsertPendingItem(
                cur.pendingP2PApprovals,
                req,
              ),
              ...(grant
                ? { p2pGrants: upsertGrant(cur.p2pGrants, grant) }
                : {}),
            }),
          )
          if (grant && toKey !== fromKey) {
            detailsByKey = patchDetailInMap(detailsByKey, toKey, (cur) => ({
              ...cur,
              p2pGrants: upsertGrant(cur.p2pGrants, grant),
            }))
          }
          return {
            ...prev,
            resolvedP2PByKey:
              req.status === 'pending'
                ? prev.resolvedP2PByKey
                : {
                    ...prev.resolvedP2PByKey,
                    [fromKey]: {
                      ...(prev.resolvedP2PByKey[fromKey] ?? {}),
                      [req.id]: req,
                    },
                  },
            detailsByKey,
          }
        },
      }
    }
    case 'thread_todo_updated': {
      const key = formatProjectKey(hostId, event.projectSlug)
      return {
        update: (prev) => {
          const detailsByKey = patchDetailInMap(
            prev.detailsByKey,
            key,
            (cur) => ({
              ...cur,
              todosByThreadId: {
                ...cur.todosByThreadId,
                [event.threadId]: event.todo,
              },
            }),
          )
          return detailsByKey === prev.detailsByKey
            ? prev
            : { ...prev, detailsByKey }
        },
      }
    }
    case 'reconciled':
      return {
        reloadKeys: event.changedProjectSlugs.map((slug) =>
          formatProjectKey(hostId, slug),
        ),
      }
    case 'project_notification':
      return {
        update: (prev) => ({ ...prev, recentNotification: event.notification }),
      }
    case 'p2p_grants_revoked':
    case 'approval_resolved':
    case 'thread_slept':
    case 'thread_woken':
      return { reloadKeys: [formatProjectKey(hostId, event.projectSlug)] }
    case 'project_message_appended': {
      if (event.target !== 'channel') return { forwardMessageEvent: true }
      const msg = event.message
      const hasDecisions = (msg.decisions?.length ?? 0) > 0
      if (!hasDecisions && !msg.decisionResolution) {
        return { forwardMessageEvent: true }
      }
      const key = formatProjectKey(hostId, event.projectSlug)
      return {
        forwardMessageEvent: true,
        update: (prev) => {
          const detailsByKey = patchDetailInMap(
            prev.detailsByKey,
            key,
            (cur) => ({
              ...cur,
              pendingDecisions: mergePendingDecisionMessages(
                cur.pendingDecisions,
                [msg],
              ),
            }),
          )
          return detailsByKey === prev.detailsByKey
            ? prev
            : { ...prev, detailsByKey }
        },
      }
    }
    case 'project_messages_replaced':
      return event.target === 'channel'
        ? {
            forwardMessageEvent: true,
            reloadKeys: [formatProjectKey(hostId, event.projectSlug)],
          }
        : { forwardMessageEvent: true }
    case 'project_queue_changed':
    case 'project_subscriptions_changed':
    case 'project_turn_state_changed':
      return { forwardMessageEvent: true }
    default:
      return {}
  }
}

export function resolveEffectiveThreadStatus(
  thread: ProjectThreadRef,
  liveTerminal?: HerdrTerminal,
): ProjectThreadStatus {
  if (thread.status === 'done' || liveTerminal?.state !== 'live') {
    return thread.status
  }
  const s = liveTerminal.status?.state
  if (s === 'blocked' || s === 'error') return 'waiting_human'
  if (s === 'working') return 'working'
  if (s === 'done' || s === 'idle') {
    return thread.status === 'waiting_human' ||
      (thread.status === 'working' && liveTerminal.turn > 0)
      ? 'ready_for_review'
      : thread.status
  }
  return thread.status
}

function resolveUnlistedLiveMain(
  threads: readonly ProjectThreadRef[],
  byAddr: ReadonlyMap<string, HerdrTerminal> | null,
  mainTerminalAddress?: string | null,
): HerdrTerminal | null {
  if (
    !mainTerminalAddress ||
    !byAddr ||
    threads.some((t) => t.terminalAddress === mainTerminalAddress)
  ) {
    return null
  }
  const term = byAddr.get(mainTerminalAddress)
  return term?.state === 'live' ? term : null
}

export function computeProjectThreadCounts(
  threads: readonly ProjectThreadRef[],
  herdrTerminals?: readonly HerdrTerminal[],
  pendingP2PCount = 0,
  mainTerminalAddress?: string | null,
): { waiting: number; working: number; ready: number; done: number } {
  const byAddr = herdrTerminals
    ? new Map(herdrTerminals.map((t) => [t.address, t]))
    : null
  let waiting = pendingP2PCount
  let working = 0
  let ready = 0
  let done = 0
  for (const thread of threads) {
    const status = resolveEffectiveThreadStatus(
      thread,
      byAddr?.get(thread.terminalAddress),
    )
    if (status === 'waiting_human') waiting += 1
    else if (status === 'working') working += 1
    else if (status === 'ready_for_review') ready += 1
    else done += 1
  }
  const mainTerm = resolveUnlistedLiveMain(threads, byAddr, mainTerminalAddress)
  const mainState = mainTerm?.status?.state
  if (mainState === 'blocked' || mainState === 'error') waiting += 1
  else if (mainState === 'working') working += 1
  return { waiting, working, ready, done }
}

export type ProjectSidebarStatusMark = Exclude<
  HerdrSidebarStatusMarkKind,
  'done'
>

export type ProjectHerdrStatusContext = Pick<
  HerdrSnapshot,
  'activeSubagents' | 'sleeping' | 'snoozed' | 'disconnected'
>

const PROJECT_STATUS_MARK_RANK: Readonly<
  Record<ProjectSidebarStatusMark, number>
> = { thinking: 1, working: 2, blocked: 3 }

export function mergeProjectStatusMark(
  a: ProjectSidebarStatusMark | null,
  b: ProjectSidebarStatusMark | null,
): ProjectSidebarStatusMark | null {
  if (!a) return b
  if (!b) return a
  return PROJECT_STATUS_MARK_RANK[b] > PROJECT_STATUS_MARK_RANK[a] ? b : a
}

export function resolveThreadStatusMark(
  thread: ProjectThreadRef,
  liveTerminal?: HerdrTerminal,
  herdrContext?: ProjectHerdrStatusContext,
): ProjectSidebarStatusMark | null {
  if (thread.status === 'done') return null
  if (liveTerminal?.state === 'live') {
    const raw = statusMarkOf(
      liveTerminal,
      terminalProjectionContext(liveTerminal, herdrContext),
    )
    if (raw === 'blocked' || raw === 'working' || raw === 'thinking') return raw
    const effective = resolveEffectiveThreadStatus(thread, liveTerminal)
    if (effective === 'waiting_human') return 'blocked'
    if (effective === 'working') return 'thinking'
    return null
  }
  if (thread.status === 'waiting_human') return 'blocked'
  if (thread.status === 'working') return 'thinking'
  return null
}

export function resolveProjectSidebarStatusMark(
  threads: readonly ProjectThreadRef[],
  herdrTerminals?: readonly HerdrTerminal[],
  pendingP2PCount = 0,
  mainTerminalAddress?: string | null,
  herdrContext?: ProjectHerdrStatusContext,
): ProjectSidebarStatusMark | null {
  if (pendingP2PCount > 0) return 'blocked'
  const byAddr = herdrTerminals
    ? new Map(herdrTerminals.map((t) => [t.address, t]))
    : null
  let best: ProjectSidebarStatusMark | null = null
  for (const thread of threads) {
    best = mergeProjectStatusMark(
      best,
      resolveThreadStatusMark(
        thread,
        byAddr?.get(thread.terminalAddress),
        herdrContext,
      ),
    )
    if (best === 'blocked') return 'blocked'
  }
  const mainTerm = resolveUnlistedLiveMain(threads, byAddr, mainTerminalAddress)
  if (mainTerm) {
    const raw = statusMarkOf(
      mainTerm,
      terminalProjectionContext(mainTerm, herdrContext),
    )
    if (raw === 'blocked' || raw === 'working' || raw === 'thinking') {
      best = mergeProjectStatusMark(best, raw)
    }
  }
  return best
}

export function mergePendingDecisionMessages(
  infoPending: readonly ProjectMessage[],
  channelMessages: readonly ProjectMessage[],
): ProjectMessage[] {
  const byId = new Map<string, ProjectMessage>()
  for (const msg of infoPending) {
    if ((msg.decisions?.length ?? 0) > 0 && !msg.decisionResolution) {
      byId.set(msg.id, msg)
    }
  }
  for (const msg of channelMessages) {
    if (msg.decisionResolution) {
      byId.delete(msg.id)
    } else if ((msg.decisions?.length ?? 0) > 0) {
      byId.set(msg.id, msg)
    }
  }
  return [...byId.values()].sort(
    (a, b) => a.timestamp - b.timestamp || a.id.localeCompare(b.id),
  )
}

export function totalProjectsWaitingCount(
  snap: ProjectsStoreState,
  herdrTerminals?: readonly HerdrTerminal[],
): number {
  let total = 0
  for (const project of snap.projects) {
    const detail = snap.detailsByKey[projectRecordKey(project)]
    const pendingP2P = detail
      ? detail.pendingP2PApprovals.filter((r) => r.status === 'pending').length
      : 0
    const pendingDecisions = detail ? detail.pendingDecisions.length : 0
    total +=
      computeProjectThreadCounts(
        detail?.threads ?? [],
        herdrTerminals,
        pendingP2P,
        detail?.project.mainTerminalAddress ?? project.mainTerminalAddress,
      ).waiting + pendingDecisions
  }
  return total
}
