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
  ProjectNotificationEvent,
  ProjectRecord,
  ProjectThreadProposal,
  ProjectThreadRef,
  ProjectThreadStatus,
  ProjectThreadTodoSummary,
} from '../../shared/projects.ts'
import type { ProjectsBridgeEvent } from '../../shared/projects-bridge.ts'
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
  p2pGrants: P2PGrant[]
  todosByThreadId: Record<string, ProjectThreadTodoSummary | null>
  libraryRootPath?: string
  linkedFolders?: LibraryLinkedFolder[]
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

function upsertProposal(
  list: readonly ProjectThreadProposal[],
  proposal: ProjectThreadProposal,
): ProjectThreadProposal[] {
  const idx = list.findIndex((item) => item.id === proposal.id)
  if (proposal.status !== 'pending') {
    return idx < 0
      ? list.slice()
      : list.filter((item) => item.id !== proposal.id)
  }
  if (idx < 0) return [...list, proposal]
  const next = list.slice()
  next[idx] = proposal
  return next
}

function upsertP2PApproval(
  list: readonly P2PApprovalRequest[],
  request: P2PApprovalRequest,
): P2PApprovalRequest[] {
  const idx = list.findIndex((item) => item.id === request.id)
  if (request.status !== 'pending') {
    return idx < 0
      ? list.slice()
      : list.filter((item) => item.id !== request.id)
  }
  if (idx < 0) return [...list, request]
  const next = list.slice()
  next[idx] = request
  return next
}

function omitKeysMatching<T>(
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
  const nextProjects = prev.projects.filter(
    (p) => !predicate(projectRecordKey(p)),
  )
  const nextDetails = omitKeysMatching(prev.detailsByKey, predicate)
  const nextDetailErrors = omitKeysMatching(prev.detailErrorsByKey, predicate)
  const nextOverview = omitKeysMatching(prev.overviewOpenByKey, predicate)
  const nextTouched = omitKeysMatching(prev.overviewTouchedByKey, predicate)
  const nextProposals = omitKeysMatching(prev.resolvedProposalsByKey, predicate)
  const nextP2P = omitKeysMatching(prev.resolvedP2PByKey, predicate)
  if (
    nextProjects.length === prev.projects.length &&
    nextDetails === prev.detailsByKey &&
    nextDetailErrors === prev.detailErrorsByKey &&
    nextOverview === prev.overviewOpenByKey &&
    nextTouched === prev.overviewTouchedByKey &&
    nextProposals === prev.resolvedProposalsByKey &&
    nextP2P === prev.resolvedP2PByKey
  ) {
    return prev
  }
  return {
    ...prev,
    projects: nextProjects,
    detailsByKey: nextDetails,
    detailErrorsByKey: nextDetailErrors,
    overviewOpenByKey: nextOverview,
    overviewTouchedByKey: nextTouched,
    resolvedProposalsByKey: nextProposals,
    resolvedP2PByKey: nextP2P,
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
        update: (prev) => {
          const cur = prev.detailsByKey[key]
          return {
            ...prev,
            projects: upsertProjectRecord(prev.projects, updated),
            detailsByKey: cur
              ? { ...prev.detailsByKey, [key]: { ...cur, project: updated } }
              : prev.detailsByKey,
          }
        },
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
        update: (prev) => {
          const cur = prev.detailsByKey[key]
          return {
            ...prev,
            projects: prev.projects.map((p) =>
              projectRecordKey(p) === key
                ? { ...p, mainTerminalAddress: event.terminalAddress }
                : p,
            ),
            detailsByKey: cur
              ? {
                  ...prev.detailsByKey,
                  [key]: {
                    ...cur,
                    project: {
                      ...cur.project,
                      mainTerminalAddress: event.terminalAddress,
                    },
                  },
                }
              : prev.detailsByKey,
          }
        },
        reloadKeys: [key],
      }
    }
    case 'thread_launched':
    case 'thread_adopted': {
      const key = formatProjectKey(hostId, event.projectSlug)
      return {
        update: (prev) => {
          const cur = prev.detailsByKey[key]
          return {
            ...prev,
            overviewOpenByKey:
              prev.overviewOpenByKey[key] === true
                ? prev.overviewOpenByKey
                : { ...prev.overviewOpenByKey, [key]: true },
            detailsByKey: cur
              ? {
                  ...prev.detailsByKey,
                  [key]: {
                    ...cur,
                    threads: upsertThread(cur.threads, event.thread),
                  },
                }
              : prev.detailsByKey,
          }
        },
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
          const cur = prev.detailsByKey[key]
          if (!cur) return prev
          return {
            ...prev,
            detailsByKey: {
              ...prev.detailsByKey,
              [key]: {
                ...cur,
                threads: upsertThread(cur.threads, event.thread),
              },
            },
          }
        },
      }
    }
    case 'proposal_created':
    case 'proposal_updated': {
      const proposal = event.proposal
      const key = formatProjectKey(hostId, proposal.projectSlug)
      return {
        update: (prev) => {
          const cur = prev.detailsByKey[key]
          const nextResolved =
            proposal.status === 'pending'
              ? prev.resolvedProposalsByKey
              : {
                  ...prev.resolvedProposalsByKey,
                  [key]: {
                    ...(prev.resolvedProposalsByKey[key] ?? {}),
                    [proposal.id]: proposal,
                  },
                }
          const shouldAutoOpen =
            proposal.items.some((item) => item.status === 'started') &&
            !prev.overviewOpenByKey[key]
          return {
            ...prev,
            resolvedProposalsByKey: nextResolved,
            overviewOpenByKey: shouldAutoOpen
              ? { ...prev.overviewOpenByKey, [key]: true }
              : prev.overviewOpenByKey,
            detailsByKey: cur
              ? {
                  ...prev.detailsByKey,
                  [key]: {
                    ...cur,
                    pendingProposals: upsertProposal(
                      cur.pendingProposals,
                      proposal,
                    ),
                  },
                }
              : prev.detailsByKey,
          }
        },
      }
    }
    case 'p2p_approval_requested':
    case 'p2p_approval_resolved': {
      const req = event.request
      const fromKey = formatProjectKey(hostId, req.fromProjectSlug)
      const toKey = formatProjectKey(hostId, req.toProjectSlug)
      const grant =
        event.type === 'p2p_approval_resolved' ? event.grant : undefined
      return {
        update: (prev) => {
          const nextResolved =
            req.status === 'pending'
              ? prev.resolvedP2PByKey
              : {
                  ...prev.resolvedP2PByKey,
                  [fromKey]: {
                    ...(prev.resolvedP2PByKey[fromKey] ?? {}),
                    [req.id]: req,
                  },
                }
          let nextDetails = prev.detailsByKey
          const upsertGrant = (grants: P2PGrant[], nextGrant: P2PGrant) => [
            ...grants.filter((g) => g.key !== nextGrant.key),
            nextGrant,
          ]
          const fromCur = nextDetails[fromKey]
          if (fromCur) {
            nextDetails = {
              ...nextDetails,
              [fromKey]: {
                ...fromCur,
                pendingP2PApprovals: upsertP2PApproval(
                  fromCur.pendingP2PApprovals,
                  req,
                ),
                ...(grant
                  ? { p2pGrants: upsertGrant(fromCur.p2pGrants, grant) }
                  : {}),
              },
            }
          }
          if (grant && toKey !== fromKey && nextDetails[toKey]) {
            const toCur = nextDetails[toKey]!
            nextDetails = {
              ...nextDetails,
              [toKey]: {
                ...toCur,
                p2pGrants: upsertGrant(toCur.p2pGrants, grant),
              },
            }
          }
          return {
            ...prev,
            resolvedP2PByKey: nextResolved,
            detailsByKey: nextDetails,
          }
        },
      }
    }
    case 'thread_todo_updated': {
      const key = formatProjectKey(hostId, event.projectSlug)
      const { threadId, todo } = event
      return {
        update: (prev) => {
          const cur = prev.detailsByKey[key]
          if (!cur) return prev
          return {
            ...prev,
            detailsByKey: {
              ...prev.detailsByKey,
              [key]: {
                ...cur,
                todosByThreadId: { ...cur.todosByThreadId, [threadId]: todo },
              },
            },
          }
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
    case 'project_message_appended':
    case 'project_messages_replaced':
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
  if (thread.status === 'done') return 'done'
  if (!liveTerminal) return thread.status
  if (liveTerminal.state === 'live') {
    const s = liveTerminal.status?.state
    if (s === 'blocked' || s === 'error') return 'waiting_human'
    if (s === 'working') return 'working'
    if (s === 'done' || s === 'idle') {
      return thread.status === 'waiting_human'
        ? 'ready_for_review'
        : thread.status === 'working' && liveTerminal.turn > 0
          ? 'ready_for_review'
          : thread.status
    }
  }
  return thread.status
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
  if (
    mainTerminalAddress &&
    byAddr &&
    !threads.some((t) => t.terminalAddress === mainTerminalAddress)
  ) {
    const mainTerm = byAddr.get(mainTerminalAddress)
    if (mainTerm?.state === 'live') {
      const s = mainTerm.status?.state
      if (s === 'blocked' || s === 'error') waiting += 1
      else if (s === 'working') working += 1
    }
  }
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
> = {
  thinking: 1,
  working: 2,
  blocked: 3,
}

export function mergeProjectStatusMark(
  a: ProjectSidebarStatusMark | null,
  b: ProjectSidebarStatusMark | null,
): ProjectSidebarStatusMark | null {
  if (!a) return b
  if (!b) return a
  return PROJECT_STATUS_MARK_RANK[b] > PROJECT_STATUS_MARK_RANK[a] ? b : a
}

/**
 * Resolves a single Project thread's Pack A status mark using the shared
 * `statusMarkOf` classifier from `terminal-classify.ts`. Intentionally omits
 * `'done'` because Projects `Messages` mode does not bump `herdr.seen` and
 * silent background wakes increment `terminal.turn`.
 */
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
    if (raw === 'blocked' || raw === 'working' || raw === 'thinking') {
      return raw
    }
    const effective = resolveEffectiveThreadStatus(thread, liveTerminal)
    if (effective === 'waiting_human') return 'blocked'
    if (effective === 'working') return 'thinking'
    return null
  }
  if (thread.status === 'waiting_human') return 'blocked'
  if (thread.status === 'working') return 'thinking'
  return null
}

/**
 * Aggregates a Project's sidebar Pack A status mark across its Main Coordinator,
 * active Threads, and pending cross-project P2P approvals using strict priority:
 * `blocked > working > thinking > null` (idle).
 */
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
    const mark = resolveThreadStatusMark(
      thread,
      byAddr?.get(thread.terminalAddress),
      herdrContext,
    )
    best = mergeProjectStatusMark(best, mark)
    if (best === 'blocked') return 'blocked'
  }
  if (
    mainTerminalAddress &&
    byAddr &&
    !threads.some((t) => t.terminalAddress === mainTerminalAddress)
  ) {
    const mainTerm = byAddr.get(mainTerminalAddress)
    if (mainTerm?.state === 'live') {
      const raw = statusMarkOf(
        mainTerm,
        terminalProjectionContext(mainTerm, herdrContext),
      )
      if (raw === 'blocked' || raw === 'working' || raw === 'thinking') {
        best = mergeProjectStatusMark(best, raw)
      }
    }
  }
  return best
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
    total += computeProjectThreadCounts(
      detail?.threads ?? [],
      herdrTerminals,
      pendingP2P,
      detail?.project.mainTerminalAddress ?? project.mainTerminalAddress,
    ).waiting
  }
  return total
}
