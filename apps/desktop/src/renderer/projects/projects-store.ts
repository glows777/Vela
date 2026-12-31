/**
 * Multi-host client store for Vela Projects (`window.vela.projects`),
 * keyed by composite `ProjectKey` (`<slug>` for local, `@<hostId>/<slug>` for
 * remote hosts). Bridges live `PROJECTS_EVENT` broadcasts, remote host
 * reconnect auto-refresh / offline read-only cache retention, per-host refresh
 * generation coordination, host-scoped refresh error surfacing, and effective
 * thread status derivation into React via `useSyncExternalStore`.
 */

import type {
  ProjectRecord,
  ProjectThreadTodoSummary,
} from '../../shared/projects.ts'
import type {
  ProjectsBridge,
  ProjectsBridgeEvent,
} from '../../shared/projects-bridge.ts'
import {
  formatProjectKey,
  isLocalProjectHostId,
  type ProjectKey,
  type RemoteHostId,
  type RemoteHostSummary,
} from '../../shared/remote-hosts.ts'
import { shallowEqual } from '../desktop-store.ts'
import { errorMessage } from '../errors.ts'
import {
  projectHostIdOf,
  projectRecordKey,
  splitProjectKey,
  useCachedExternalStore,
} from './project-key-helpers.ts'
import {
  applyProjectMessageEvent,
  clearProjectMessagesForHost,
  refreshLoadedProjectMessagesForHost,
  resetProjectMessagesStoreForTest,
} from './project-messages-store.ts'
import {
  computeProjectThreadCounts,
  INITIAL_PROJECTS_STORE_STATE,
  mergeProjectStatusMark,
  normalizeProjectHost,
  type ProjectDetailState,
  type ProjectHerdrStatusContext,
  type ProjectSidebarStatusMark,
  type ProjectsStoreState,
  pruneKeysFromState,
  reduceProjectsBridgeEvent,
  resolveEffectiveThreadStatus,
  resolveProjectSidebarStatusMark,
  resolveThreadStatusMark,
  sortProjects,
  totalProjectsWaitingCount,
  upsertProjectRecord,
} from './project-store-reducers.ts'
import {
  getRemoteHostsStoreSnapshot,
  onRemoteHostsChange,
  resetRemoteHostsStoreForTest,
  startRemoteHostsStore,
} from './remote-hosts-store.ts'

export type {
  ProjectDetailState,
  ProjectHerdrStatusContext,
  ProjectSidebarStatusMark,
  ProjectsStoreState,
}
export {
  computeProjectThreadCounts,
  mergeProjectStatusMark,
  normalizeProjectHost,
  projectHostIdOf,
  projectRecordKey,
  resolveEffectiveThreadStatus,
  resolveProjectSidebarStatusMark,
  resolveThreadStatusMark,
  shallowEqual,
  sortProjects,
  splitProjectKey,
  totalProjectsWaitingCount,
}

let state: ProjectsStoreState = INITIAL_PROJECTS_STORE_STATE
let started = false
let unsubscribeEvent: (() => void) | null = null
let unsubscribeHosts: (() => void) | null = null
const listeners = new Set<() => void>()
const inflightDetails = new Map<
  ProjectKey,
  {
    promise: Promise<ProjectDetailState | null>
    startMutGen: number
  }
>()
const detailMutationGen = new Map<ProjectKey, number>()
const hostRefreshGen = new Map<RemoteHostId, number>()
const MAX_DETAIL_LOAD_ATTEMPTS = 6

function getDetailMutationGen(key: ProjectKey): number {
  return detailMutationGen.get(key) ?? 0
}

function bumpDetailMutationGen(key: ProjectKey): void {
  detailMutationGen.set(key, getDetailMutationGen(key) + 1)
}

function detailKeysForBridgeEvent(event: ProjectsBridgeEvent): ProjectKey[] {
  const hostId = isLocalProjectHostId(event.hostId) ? undefined : event.hostId
  switch (event.type) {
    case 'project_created':
    case 'project_updated':
      return [projectRecordKey(normalizeProjectHost(event.project, hostId))]
    case 'project_deleted':
      return [formatProjectKey(hostId, event.slug)]
    case 'main_launched':
    case 'main_handed_off':
    case 'thread_launched':
    case 'thread_adopted':
    case 'thread_resolved':
    case 'thread_reopened':
    case 'thread_worktree_cleaned':
    case 'thread_todo_updated':
      return [formatProjectKey(hostId, event.projectSlug)]
    case 'proposal_created':
    case 'proposal_updated':
      return [formatProjectKey(hostId, event.proposal.projectSlug)]
    case 'p2p_approval_requested':
    case 'p2p_approval_resolved': {
      const fromKey = formatProjectKey(hostId, event.request.fromProjectSlug)
      const toKey = formatProjectKey(hostId, event.request.toProjectSlug)
      return fromKey === toKey ? [fromKey] : [fromKey, toKey]
    }
    default:
      return []
  }
}

function emit(): void {
  for (const listener of [...listeners]) listener()
}

function getHostGeneration(hostId: RemoteHostId): number {
  return hostRefreshGen.get(hostId) ?? 0
}

function bumpHostGeneration(hostId: RemoteHostId): number {
  const next = getHostGeneration(hostId) + 1
  hostRefreshGen.set(hostId, next)
  return next
}

function isConfiguredRemoteHost(hostId: string | undefined): boolean {
  if (isLocalProjectHostId(hostId)) return true
  const hostsSnap = getRemoteHostsStoreSnapshot()
  if (!hostsSnap.available || !hostsSnap.ready) return true
  return hostsSnap.hosts.some((item) => item.id === hostId)
}

function omitHostError(
  record: Record<RemoteHostId, string>,
  hostId: RemoteHostId,
): Record<RemoteHostId, string> {
  if (!(hostId in record)) return record
  const next = { ...record }
  delete next[hostId]
  return next
}

export function updateProjectsStoreState(
  updater: (prev: ProjectsStoreState) => ProjectsStoreState,
): void {
  const next = updater(state)
  if (next === state) return
  state = next
  emit()
}

export function getProjectsBridge(): ProjectsBridge | undefined {
  if (typeof window === 'undefined') return undefined
  return window.vela?.projects
}

export function hasProjectsBridge(): boolean {
  return Boolean(getProjectsBridge())
}

export function applyProjectsBridgeEvent(event: ProjectsBridgeEvent): void {
  if (
    !isLocalProjectHostId(event.hostId) &&
    !isConfiguredRemoteHost(event.hostId)
  ) {
    return
  }
  const detailKeys = detailKeysForBridgeEvent(event)
  for (const key of detailKeys) {
    bumpDetailMutationGen(key)
  }
  const reduced = reduceProjectsBridgeEvent(event)
  if (reduced.forwardMessageEvent) {
    applyProjectMessageEvent(event)
  }
  if (reduced.update) {
    updateProjectsStoreState(reduced.update)
  }
  const missingDetailReloads =
    event.type === 'thread_launched' || event.type === 'thread_adopted'
      ? detailKeys.filter((key) => !state.detailsByKey[key])
      : []
  const reloadKeys =
    reduced.reloadKeys || missingDetailReloads.length > 0
      ? [...new Set([...(reduced.reloadKeys ?? []), ...missingDetailReloads])]
      : null
  if (reloadKeys) {
    for (const key of reloadKeys) {
      void loadProjectDetail(key)
    }
  }
}

export async function refreshRemoteHostProjects(
  hostId: RemoteHostId,
): Promise<ProjectRecord[]> {
  const bridge = getProjectsBridge()
  if (!bridge || isLocalProjectHostId(hostId)) return []
  const gen = bumpHostGeneration(hostId)
  try {
    const raw = await bridge.listProjects({ includeArchived: false, hostId })
    if (getHostGeneration(hostId) !== gen || !isConfiguredRemoteHost(hostId)) {
      return []
    }
    const hostProjects = sortProjects(
      (Array.isArray(raw) ? raw : []).map((p) =>
        normalizeProjectHost(p, hostId),
      ),
    )
    const freshKeys = new Set(hostProjects.map(projectRecordKey))
    const hostPrefix = `@${hostId}/`

    updateProjectsStoreState((prev) => {
      const pruned = pruneKeysFromState(
        prev,
        (key) => key.startsWith(hostPrefix) && !freshKeys.has(key),
      )
      const otherProjects = pruned.projects.filter(
        (p) => !projectRecordKey(p).startsWith(hostPrefix),
      )
      return {
        ...pruned,
        available: true,
        ready: true,
        hostErrorsByHostId: omitHostError(pruned.hostErrorsByHostId, hostId),
        projects: sortProjects([...otherProjects, ...hostProjects]),
      }
    })

    await Promise.all(
      hostProjects.map((p) =>
        loadProjectDetail(projectRecordKey(p)).catch(() => null),
      ),
    )
    if (getHostGeneration(hostId) === gen && isConfiguredRemoteHost(hostId)) {
      refreshLoadedProjectMessagesForHost(hostId)
    }
    return hostProjects
  } catch (cause) {
    if (getHostGeneration(hostId) !== gen || !isConfiguredRemoteHost(hostId)) {
      return []
    }
    const msg = errorMessage(cause)
    updateProjectsStoreState((prev) => ({
      ...prev,
      available: true,
      ready: true,
      hostErrorsByHostId: { ...prev.hostErrorsByHostId, [hostId]: msg },
    }))
    return []
  }
}

function handleRemoteHostsTransition(
  prevHosts: readonly RemoteHostSummary[],
  nextHosts: readonly RemoteHostSummary[],
): void {
  const prevById = new Map(prevHosts.map((h) => [h.id, h]))
  const nextById = new Map(nextHosts.map((h) => [h.id, h]))

  // Prune projects & cached state for hosts that were explicitly removed and
  // advance their generation so any in-flight RPCs cannot resurrect them.
  for (const prev of prevHosts) {
    if (!nextById.has(prev.id)) {
      bumpHostGeneration(prev.id)
      const hostPrefix = `@${prev.id}/`
      clearProjectMessagesForHost(prev.id)
      updateProjectsStoreState((cur) => {
        const pruned = pruneKeysFromState(cur, (key) =>
          key.startsWith(hostPrefix),
        )
        return {
          ...pruned,
          hostErrorsByHostId: omitHostError(pruned.hostErrorsByHostId, prev.id),
        }
      })
    }
  }

  for (const next of nextHosts) {
    const prev = prevById.get(next.id)
    // Refresh projects, details, and loaded messages when a remote host connects/reconnects.
    if (
      next.status.state === 'connected' &&
      prev?.status.state !== 'connected'
    ) {
      void refreshRemoteHostProjects(next.id)
    }
    // Keep cached hostName labels in sync when a host is renamed.
    if (prev && prev.name !== next.name) {
      const hostPrefix = `@${next.id}/`
      updateProjectsStoreState((cur) => {
        let changed = false
        const projects = cur.projects.map((p) => {
          if (!projectRecordKey(p).startsWith(hostPrefix)) return p
          changed = true
          return { ...p, hostName: next.name }
        })
        const detailsByKey = { ...cur.detailsByKey }
        for (const [k, detail] of Object.entries(detailsByKey)) {
          if (!k.startsWith(hostPrefix)) continue
          changed = true
          detailsByKey[k] = {
            ...detail,
            project: { ...detail.project, hostName: next.name },
          }
        }
        return changed ? { ...cur, projects, detailsByKey } : cur
      })
    }
  }
}

export async function refreshProjectsList(): Promise<ProjectRecord[]> {
  const bridge = getProjectsBridge()
  if (!bridge) return []
  const startHostGens = new Map(hostRefreshGen)
  const hostsAtStart = getRemoteHostsStoreSnapshot().hosts
  for (const h of hostsAtStart) {
    if (!startHostGens.has(h.id)) startHostGens.set(h.id, 0)
  }

  updateProjectsStoreState((prev) => ({ ...prev, loading: true, error: null }))
  try {
    const raw = await bridge.listProjects({ includeArchived: false })
    const fetchedAll = sortProjects(
      (Array.isArray(raw) ? raw : []).map((p) => normalizeProjectHost(p)),
    )
    // Drop fetched entries for removed remote hosts OR hosts whose dedicated
    // refresh ran at a newer generation while this aggregate RPC was in flight.
    const eligibleFetched = fetchedAll.filter((p) => {
      if (isLocalProjectHostId(p.hostId)) return true
      const hid = p.hostId!
      if (!isConfiguredRemoteHost(hid)) return false
      return getHostGeneration(hid) === (startHostGens.get(hid) ?? 0)
    })
    const eligibleFetchedKeys = new Set(eligibleFetched.map(projectRecordKey))
    const currentHosts = getRemoteHostsStoreSnapshot().hosts
    const offlineHostIds = new Set(
      currentHosts
        .filter((h) => h.status.state !== 'connected')
        .map((h) => h.id),
    )

    updateProjectsStoreState((prev) => {
      // Preserve cached remote projects when:
      // 1. A newer per-host refresh advanced that host's generation, OR
      // 2. The configured host is currently offline (read-only offline cache).
      const preservedRemote = prev.projects.filter((p) => {
        if (isLocalProjectHostId(p.hostId)) return false
        const hid = p.hostId!
        if (!isConfiguredRemoteHost(hid)) return false
        if (getHostGeneration(hid) !== (startHostGens.get(hid) ?? 0)) {
          return true
        }
        return (
          offlineHostIds.has(hid) &&
          !eligibleFetchedKeys.has(projectRecordKey(p))
        )
      })
      return {
        ...prev,
        available: true,
        ready: true,
        loading: false,
        error: null,
        projects: sortProjects([...eligibleFetched, ...preservedRemote]),
      }
    })
    await Promise.all(
      eligibleFetched.map((p) =>
        loadProjectDetail(projectRecordKey(p)).catch(() => null),
      ),
    )
    return state.projects
  } catch (cause) {
    updateProjectsStoreState((prev) => ({
      ...prev,
      available: true,
      ready: true,
      loading: false,
      error: errorMessage(cause),
    }))
    return []
  }
}

export async function loadProjectDetail(
  projectKey: ProjectKey,
  options?: { force?: boolean },
): Promise<ProjectDetailState | null> {
  const bridge = getProjectsBridge()
  if (!bridge || !projectKey) return null
  const { hostId, projectSlug, key } = splitProjectKey(projectKey)
  if (hostId && !isConfiguredRemoteHost(hostId)) return null
  const existing = inflightDetails.get(key)
  if (existing) {
    if (!options?.force && existing.startMutGen === getDetailMutationGen(key)) {
      return existing.promise
    }
    await existing.promise.catch(() => null)
    return loadProjectDetail(key)
  }

  const startGen = hostId ? getHostGeneration(hostId) : 0
  const entry: {
    promise: Promise<ProjectDetailState | null>
    startMutGen: number
  } = {
    promise: Promise.resolve(null),
    startMutGen: getDetailMutationGen(key),
  }
  const task = (async (): Promise<ProjectDetailState | null> => {
    try {
      for (let attempt = 0; attempt < MAX_DETAIL_LOAD_ATTEMPTS; attempt++) {
        const attemptMutGen = getDetailMutationGen(key)
        const info = await bridge.info({
          projectSlug,
          ...(hostId ? { hostId } : {}),
        })
        if (
          hostId &&
          (!isConfiguredRemoteHost(hostId) ||
            getHostGeneration(hostId) !== startGen)
        ) {
          return null
        }
        // A live bridge event mutated this project's detail while `info()` was
        // in flight; re-fetch so a stale snapshot never clobbers newer threads
        // or proposals.
        if (getDetailMutationGen(key) !== attemptMutGen) {
          if (attempt + 1 < MAX_DETAIL_LOAD_ATTEMPTS) continue
          return state.detailsByKey[key] ?? null
        }
        const normalizedProject = normalizeProjectHost(info.project, hostId)
        const prevDetail = state.detailsByKey[key]
        const incomingProposals = info.pendingProposals ?? []
        const pendingProposals = incomingProposals.filter(
          (p) => p.status === 'pending',
        )
        const actionableFailedProposals = incomingProposals.filter(
          (p) => p.status !== 'pending',
        )
        const detail: ProjectDetailState = {
          project: normalizedProject,
          instructions: info.instructions ?? '',
          threads: info.threads ?? [],
          pendingProposals,
          pendingP2PApprovals: info.pendingP2PApprovals ?? [],
          p2pGrants: info.p2pGrants ?? [],
          todosByThreadId: prevDetail?.todosByThreadId ?? {},
          loadedAt: Date.now(),
          loading: false,
          error: null,
        }
        const hasWork =
          detail.threads.length > 0 || detail.pendingProposals.length > 0
        updateProjectsStoreState((prev) => {
          const touched = Boolean(prev.overviewTouchedByKey[key])
          const nextOverviewOpen = touched
            ? (prev.overviewOpenByKey[key] ?? hasWork)
            : hasWork
          const nextDetailErrors = { ...prev.detailErrorsByKey }
          delete nextDetailErrors[key]
          const prevResolvedForKey = prev.resolvedProposalsByKey[key]
          const incomingIds = new Set(incomingProposals.map((p) => p.id))
          const retainedResolvedEntries = prevResolvedForKey
            ? Object.entries(prevResolvedForKey).filter(
                ([id, p]) =>
                  !incomingIds.has(id) &&
                  !p.items.some((item) => item.status === 'failed'),
              )
            : []
          const prunedStaleFailed =
            prevResolvedForKey !== undefined &&
            retainedResolvedEntries.length !==
              Object.keys(prevResolvedForKey).length
          const nextResolvedProposals =
            actionableFailedProposals.length > 0 || prunedStaleFailed
              ? {
                  ...prev.resolvedProposalsByKey,
                  [key]: {
                    ...Object.fromEntries(retainedResolvedEntries),
                    ...Object.fromEntries(
                      actionableFailedProposals.map((p) => [p.id, p]),
                    ),
                  },
                }
              : prev.resolvedProposalsByKey
          return {
            ...prev,
            projects: upsertProjectRecord(prev.projects, normalizedProject),
            detailsByKey: { ...prev.detailsByKey, [key]: detail },
            detailErrorsByKey: nextDetailErrors,
            resolvedProposalsByKey: nextResolvedProposals,
            overviewOpenByKey: {
              ...prev.overviewOpenByKey,
              [key]: nextOverviewOpen,
            },
          }
        })
        return detail
      }
      return state.detailsByKey[key] ?? null
    } catch (cause) {
      if (
        hostId &&
        (!isConfiguredRemoteHost(hostId) ||
          getHostGeneration(hostId) !== startGen)
      ) {
        return null
      }
      const message = errorMessage(cause)
      updateProjectsStoreState((prev) => {
        const cur = prev.detailsByKey[key]
        return {
          ...prev,
          detailErrorsByKey: { ...prev.detailErrorsByKey, [key]: message },
          ...(cur
            ? {
                detailsByKey: {
                  ...prev.detailsByKey,
                  [key]: { ...cur, loading: false, error: message },
                },
              }
            : {}),
        }
      })
      return null
    } finally {
      if (inflightDetails.get(key) === entry) {
        inflightDetails.delete(key)
      }
    }
  })()

  entry.promise = task
  inflightDetails.set(key, entry)
  return task
}

export function startProjectsStore(): void {
  if (started) return
  const bridge = getProjectsBridge()
  if (!bridge) {
    if (!state.ready) {
      state = { ...INITIAL_PROJECTS_STORE_STATE, available: false, ready: true }
      emit()
    }
    return
  }
  started = true
  state = { ...state, available: true }
  startRemoteHostsStore()
  unsubscribeHosts = onRemoteHostsChange(handleRemoteHostsTransition)
  unsubscribeEvent = bridge.onEvent(applyProjectsBridgeEvent)
  void refreshProjectsList()
}

export function stopProjectsStore(): void {
  unsubscribeEvent?.()
  unsubscribeEvent = null
  unsubscribeHosts?.()
  unsubscribeHosts = null
  started = false
  inflightDetails.clear()
  detailMutationGen.clear()
  hostRefreshGen.clear()
}

export function resetProjectsStoreForTest(): void {
  stopProjectsStore()
  resetProjectMessagesStoreForTest()
  resetRemoteHostsStoreForTest()
  state = INITIAL_PROJECTS_STORE_STATE
  listeners.clear()
}

export function getProjectsStoreSnapshot(): ProjectsStoreState {
  return state
}

function subscribe(listener: () => void): () => void {
  if (!started) startProjectsStore()
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0 && !hasProjectsBridge()) {
      stopProjectsStore()
    }
  }
}

export function useProjectsSelector<T>(
  selector: (snap: ProjectsStoreState) => T,
  isEqual: (a: T, b: T) => boolean = Object.is,
): T {
  return useCachedExternalStore(
    subscribe,
    () => state,
    INITIAL_PROJECTS_STORE_STATE,
    selector,
    isEqual,
  )
}

export function setProjectOverviewOpen(
  projectKey: ProjectKey,
  open: boolean,
): void {
  updateProjectsStoreState((prev) => ({
    ...prev,
    overviewOpenByKey: { ...prev.overviewOpenByKey, [projectKey]: open },
    overviewTouchedByKey: { ...prev.overviewTouchedByKey, [projectKey]: true },
  }))
}

export function setThreadTodoSummary(
  projectKey: ProjectKey,
  threadId: string,
  todo: ProjectThreadTodoSummary | null,
): void {
  updateProjectsStoreState((prev) => {
    const cur = prev.detailsByKey[projectKey]
    if (!cur) return prev
    return {
      ...prev,
      detailsByKey: {
        ...prev.detailsByKey,
        [projectKey]: {
          ...cur,
          todosByThreadId: { ...cur.todosByThreadId, [threadId]: todo },
        },
      },
    }
  })
}
