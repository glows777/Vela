/**
 * Multi-host client store for Vela Projects v2/v3 (`window.vela.projects`),
 * keyed by composite `ProjectKey` (`<slug>` for local, `@<hostId>/<slug>` for
 * remote hosts). Bridges live `PROJECTS_EVENT` broadcasts, remote host
 * reconnect auto-refresh / offline read-only cache retention, project detail
 * hydration, empty-project Overview state, and effective thread status
 * derivation into React via `useSyncExternalStore`.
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
  normalizeProjectHost,
  type ProjectDetailState,
  type ProjectsV2StoreState,
  pruneKeysFromState,
  reduceProjectsBridgeEvent,
  resolveEffectiveThreadStatus,
  sortProjectsV2,
  totalProjectsWaitingCount,
  upsertProjectRecord,
} from './project-store-reducers.ts'
import {
  getRemoteHostsStoreSnapshot,
  onRemoteHostsChange,
  resetRemoteHostsStoreForTest,
  startRemoteHostsStore,
} from './remote-hosts-store.ts'

export type { ProjectDetailState, ProjectsV2StoreState }
export {
  computeProjectThreadCounts,
  normalizeProjectHost,
  projectHostIdOf,
  projectRecordKey,
  resolveEffectiveThreadStatus,
  shallowEqual,
  sortProjectsV2,
  splitProjectKey,
  totalProjectsWaitingCount,
}

let state: ProjectsV2StoreState = INITIAL_PROJECTS_STORE_STATE
let started = false
let unsubscribeEvent: (() => void) | null = null
let unsubscribeHosts: (() => void) | null = null
const listeners = new Set<() => void>()
const inflightDetails = new Map<
  ProjectKey,
  Promise<ProjectDetailState | null>
>()

function emit(): void {
  for (const listener of [...listeners]) listener()
}

export function updateProjectsStoreState(
  updater: (prev: ProjectsV2StoreState) => ProjectsV2StoreState,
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

export function hasProjectsV2Bridge(): boolean {
  return Boolean(getProjectsBridge())
}

export function applyProjectsBridgeEvent(event: ProjectsBridgeEvent): void {
  const reduced = reduceProjectsBridgeEvent(event)
  if (reduced.forwardMessageEvent) {
    applyProjectMessageEvent(event)
  }
  if (reduced.update) {
    updateProjectsStoreState(reduced.update)
  }
  if (reduced.reloadKeys) {
    for (const key of reduced.reloadKeys) {
      void loadProjectDetail(key)
    }
  }
}

async function refreshHostProjects(
  hostId: RemoteHostId,
): Promise<ProjectRecord[]> {
  const bridge = getProjectsBridge()
  if (!bridge || isLocalProjectHostId(hostId)) return []
  try {
    const raw = await bridge.listProjects({ includeArchived: false, hostId })
    const hostProjects = sortProjectsV2(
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
        projects: sortProjectsV2([...otherProjects, ...hostProjects]),
      }
    })

    await Promise.all(
      hostProjects.map((p) =>
        loadProjectDetail(projectRecordKey(p)).catch(() => null),
      ),
    )
    refreshLoadedProjectMessagesForHost(hostId)
    return hostProjects
  } catch {
    return []
  }
}

function handleRemoteHostsTransition(
  prevHosts: readonly RemoteHostSummary[],
  nextHosts: readonly RemoteHostSummary[],
): void {
  const prevById = new Map(prevHosts.map((h) => [h.id, h]))
  const nextById = new Map(nextHosts.map((h) => [h.id, h]))

  // Prune projects & cached state for hosts that were explicitly removed.
  for (const prev of prevHosts) {
    if (!nextById.has(prev.id)) {
      const hostPrefix = `@${prev.id}/`
      clearProjectMessagesForHost(prev.id)
      updateProjectsStoreState((cur) =>
        pruneKeysFromState(cur, (key) => key.startsWith(hostPrefix)),
      )
    }
  }

  for (const next of nextHosts) {
    const prev = prevById.get(next.id)
    // Refresh projects, details, and loaded messages when a remote host connects/reconnects.
    if (
      next.status.state === 'connected' &&
      prev?.status.state !== 'connected'
    ) {
      void refreshHostProjects(next.id)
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
  updateProjectsStoreState((prev) => ({ ...prev, loading: true, error: null }))
  try {
    const raw = await bridge.listProjects({ includeArchived: false })
    const fetched = sortProjectsV2(
      (Array.isArray(raw) ? raw : []).map((p) => normalizeProjectHost(p)),
    )
    const fetchedKeys = new Set(fetched.map(projectRecordKey))
    const offlineHostIds = new Set(
      getRemoteHostsStoreSnapshot()
        .hosts.filter((h) => h.status.state !== 'connected')
        .map((h) => h.id),
    )

    updateProjectsStoreState((prev) => {
      // Preserve cached projects from configured-but-disconnected remote hosts
      // so open views & sidebar entries stay readable while offline.
      const retainedOffline = prev.projects.filter((p) => {
        if (isLocalProjectHostId(p.hostId)) return false
        return (
          offlineHostIds.has(p.hostId!) && !fetchedKeys.has(projectRecordKey(p))
        )
      })
      return {
        ...prev,
        available: true,
        ready: true,
        loading: false,
        error: null,
        projects: sortProjectsV2([...fetched, ...retainedOffline]),
      }
    })
    await Promise.all(
      fetched.map((p) =>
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
): Promise<ProjectDetailState | null> {
  const bridge = getProjectsBridge()
  if (!bridge || !projectKey) return null
  const { hostId, projectSlug, key } = splitProjectKey(projectKey)
  const existing = inflightDetails.get(key)
  if (existing) return existing

  const task = (async (): Promise<ProjectDetailState | null> => {
    try {
      const info = await bridge.info({
        projectSlug,
        ...(hostId ? { hostId } : {}),
      })
      const normalizedProject = normalizeProjectHost(info.project, hostId)
      const prevDetail = state.detailsByKey[key]
      const detail: ProjectDetailState = {
        project: normalizedProject,
        instructions: info.instructions ?? '',
        activeWork: info.activeWork ?? '',
        threads: info.threads ?? [],
        pendingProposals: info.pendingProposals ?? [],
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
        return {
          ...prev,
          projects: upsertProjectRecord(prev.projects, normalizedProject),
          detailsByKey: { ...prev.detailsByKey, [key]: detail },
          detailErrorsByKey: nextDetailErrors,
          overviewOpenByKey: {
            ...prev.overviewOpenByKey,
            [key]: nextOverviewOpen,
          },
        }
      })
      return detail
    } catch (cause) {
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
      inflightDetails.delete(key)
    }
  })()

  inflightDetails.set(key, task)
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
}

export function resetProjectsStoreForTest(): void {
  stopProjectsStore()
  resetProjectMessagesStoreForTest()
  resetRemoteHostsStoreForTest()
  state = INITIAL_PROJECTS_STORE_STATE
  listeners.clear()
}

export function getProjectsStoreSnapshot(): ProjectsV2StoreState {
  return state
}

function subscribe(listener: () => void): () => void {
  if (!started) startProjectsStore()
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0 && !hasProjectsV2Bridge()) {
      stopProjectsStore()
    }
  }
}

export function useProjectsSelector<T>(
  selector: (snap: ProjectsV2StoreState) => T,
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
