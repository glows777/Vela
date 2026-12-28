/**
 * Client store for Vela Projects v2 (`window.vela.projects`), bridging live
 * `PROJECTS_EVENT` broadcasts, project detail hydration, empty-project Overview
 * auto-collapse/expand state, and effective thread status derivation into React
 * via `useSyncExternalStore`.
 */

import { useRef, useSyncExternalStore } from 'react'
import type { HerdrTerminal } from '../../shared/herdr.ts'
import type {
  P2PApprovalRequest,
  P2PGrant,
  ProjectNotificationEvent,
  ProjectPendingMainUpdate,
  ProjectRecord,
  ProjectThreadProposal,
  ProjectThreadRef,
  ProjectThreadStatus,
  ProjectThreadTodoSummary,
} from '../../shared/projects.ts'
import type {
  ProjectsBridge,
  ProjectsBridgeEvent,
} from '../../shared/projects-bridge.ts'
import { shallowEqual } from '../desktop-store.ts'
import { errorMessage } from '../errors.ts'

export { shallowEqual }

export type ProjectDetailState = {
  project: ProjectRecord
  instructions: string
  activeWork: string
  threads: ProjectThreadRef[]
  pendingProposals: ProjectThreadProposal[]
  pendingP2PApprovals: P2PApprovalRequest[]
  p2pGrants: P2PGrant[]
  pendingMainUpdates: ProjectPendingMainUpdate[]
  todosByThreadId: Record<string, ProjectThreadTodoSummary | null>
  loadedAt: number
  loading: boolean
  error: string | null
}

export type ProjectsV2StoreState = {
  available: boolean
  ready: boolean
  loading: boolean
  error: string | null
  projects: ProjectRecord[]
  detailsBySlug: Record<string, ProjectDetailState>
  detailErrorsBySlug: Record<string, string>
  overviewOpenBySlug: Record<string, boolean>
  overviewTouchedBySlug: Record<string, boolean>
  resolvedProposalsById: Record<string, ProjectThreadProposal>
  resolvedP2PById: Record<string, P2PApprovalRequest>
  pendingMainUpdatesBySlug: Record<string, ProjectPendingMainUpdate[]>
  recentNotification: ProjectNotificationEvent | null
}

const INITIAL_STATE: ProjectsV2StoreState = {
  available: false,
  ready: false,
  loading: false,
  error: null,
  projects: [],
  detailsBySlug: {},
  detailErrorsBySlug: {},
  overviewOpenBySlug: {},
  overviewTouchedBySlug: {},
  resolvedProposalsById: {},
  resolvedP2PById: {},
  pendingMainUpdatesBySlug: {},
  recentNotification: null,
}

let state: ProjectsV2StoreState = INITIAL_STATE
let started = false
let unsubscribeEvent: (() => void) | null = null
const listeners = new Set<() => void>()
const inflightDetails = new Map<string, Promise<ProjectDetailState | null>>()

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

export function sortProjectsV2(
  list: readonly ProjectRecord[],
): ProjectRecord[] {
  return [...list]
    .filter((item) => !item.archived)
    .sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
      if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt
      return a.name.localeCompare(b.name)
    })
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

export function applyProjectsBridgeEvent(event: ProjectsBridgeEvent): void {
  switch (event.type) {
    case 'project_created': {
      const created = event.project
      updateProjectsStoreState((prev) => ({
        ...prev,
        projects: sortProjectsV2([
          ...prev.projects.filter((p) => p.slug !== created.slug),
          created,
        ]),
        overviewOpenBySlug:
          prev.overviewOpenBySlug[created.slug] === undefined
            ? { ...prev.overviewOpenBySlug, [created.slug]: false }
            : prev.overviewOpenBySlug,
      }))
      void loadProjectDetail(created.slug)
      return
    }
    case 'project_updated': {
      const updated = event.project
      updateProjectsStoreState((prev) => {
        const cur = prev.detailsBySlug[updated.slug]
        return {
          ...prev,
          projects: sortProjectsV2([
            ...prev.projects.filter((p) => p.slug !== updated.slug),
            updated,
          ]),
          detailsBySlug: cur
            ? {
                ...prev.detailsBySlug,
                [updated.slug]: { ...cur, project: updated },
              }
            : prev.detailsBySlug,
        }
      })
      return
    }
    case 'project_deleted': {
      updateProjectsStoreState((prev) => {
        const nextDetails = { ...prev.detailsBySlug }
        delete nextDetails[event.slug]
        const nextDetailErrors = { ...prev.detailErrorsBySlug }
        delete nextDetailErrors[event.slug]
        const nextOverview = { ...prev.overviewOpenBySlug }
        delete nextOverview[event.slug]
        const nextTouched = { ...prev.overviewTouchedBySlug }
        delete nextTouched[event.slug]
        const nextPendingUpdates = { ...prev.pendingMainUpdatesBySlug }
        delete nextPendingUpdates[event.slug]
        return {
          ...prev,
          projects: prev.projects.filter((p) => p.slug !== event.slug),
          detailsBySlug: nextDetails,
          detailErrorsBySlug: nextDetailErrors,
          overviewOpenBySlug: nextOverview,
          overviewTouchedBySlug: nextTouched,
          pendingMainUpdatesBySlug: nextPendingUpdates,
        }
      })
      return
    }
    case 'main_launched':
    case 'main_handed_off': {
      updateProjectsStoreState((prev) => {
        const cur = prev.detailsBySlug[event.projectSlug]
        return {
          ...prev,
          projects: prev.projects.map((p) =>
            p.slug === event.projectSlug
              ? { ...p, mainTerminalAddress: event.terminalAddress }
              : p,
          ),
          detailsBySlug: cur
            ? {
                ...prev.detailsBySlug,
                [event.projectSlug]: {
                  ...cur,
                  project: {
                    ...cur.project,
                    mainTerminalAddress: event.terminalAddress,
                  },
                },
              }
            : prev.detailsBySlug,
        }
      })
      void loadProjectDetail(event.projectSlug)
      return
    }
    case 'thread_launched':
    case 'thread_adopted': {
      const slug = event.projectSlug
      updateProjectsStoreState((prev) => {
        const cur = prev.detailsBySlug[slug]
        return {
          ...prev,
          overviewOpenBySlug:
            prev.overviewOpenBySlug[slug] === true
              ? prev.overviewOpenBySlug
              : { ...prev.overviewOpenBySlug, [slug]: true },
          detailsBySlug: cur
            ? {
                ...prev.detailsBySlug,
                [slug]: {
                  ...cur,
                  threads: upsertThread(cur.threads, event.thread),
                },
              }
            : prev.detailsBySlug,
        }
      })
      return
    }
    case 'thread_resolved':
    case 'thread_reopened':
    case 'thread_worktree_cleaned': {
      const slug = event.projectSlug
      updateProjectsStoreState((prev) => {
        const cur = prev.detailsBySlug[slug]
        if (!cur) return prev
        return {
          ...prev,
          detailsBySlug: {
            ...prev.detailsBySlug,
            [slug]: {
              ...cur,
              threads: upsertThread(cur.threads, event.thread),
            },
          },
        }
      })
      return
    }
    case 'proposal_created':
    case 'proposal_updated': {
      const proposal = event.proposal
      const slug = proposal.projectSlug
      updateProjectsStoreState((prev) => {
        const cur = prev.detailsBySlug[slug]
        const nextResolved =
          proposal.status === 'pending'
            ? prev.resolvedProposalsById
            : { ...prev.resolvedProposalsById, [proposal.id]: proposal }
        const shouldAutoOpen =
          proposal.items.some((item) => item.status === 'started') &&
          !prev.overviewOpenBySlug[slug]
        return {
          ...prev,
          resolvedProposalsById: nextResolved,
          overviewOpenBySlug: shouldAutoOpen
            ? { ...prev.overviewOpenBySlug, [slug]: true }
            : prev.overviewOpenBySlug,
          detailsBySlug: cur
            ? {
                ...prev.detailsBySlug,
                [slug]: {
                  ...cur,
                  pendingProposals: upsertProposal(
                    cur.pendingProposals,
                    proposal,
                  ),
                },
              }
            : prev.detailsBySlug,
        }
      })
      return
    }
    case 'p2p_approval_requested':
    case 'p2p_approval_resolved': {
      const req = event.request
      const fromSlug = req.fromProjectSlug
      const toSlug = req.toProjectSlug
      const grant =
        event.type === 'p2p_approval_resolved' ? event.grant : undefined
      updateProjectsStoreState((prev) => {
        const nextResolved =
          req.status === 'pending'
            ? prev.resolvedP2PById
            : { ...prev.resolvedP2PById, [req.id]: req }
        let nextDetails = prev.detailsBySlug
        const upsertGrant = (grants: P2PGrant[], nextGrant: P2PGrant) => [
          ...grants.filter((g) => g.key !== nextGrant.key),
          nextGrant,
        ]
        const fromCur = nextDetails[fromSlug]
        if (fromCur) {
          nextDetails = {
            ...nextDetails,
            [fromSlug]: {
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
        if (grant && toSlug !== fromSlug && nextDetails[toSlug]) {
          const toCur = nextDetails[toSlug]!
          nextDetails = {
            ...nextDetails,
            [toSlug]: {
              ...toCur,
              p2pGrants: upsertGrant(toCur.p2pGrants, grant),
            },
          }
        }
        return {
          ...prev,
          resolvedP2PById: nextResolved,
          detailsBySlug: nextDetails,
        }
      })
      return
    }
    case 'thread_todo_updated': {
      const { projectSlug, threadId, todo } = event
      updateProjectsStoreState((prev) => {
        const cur = prev.detailsBySlug[projectSlug]
        if (!cur) return prev
        return {
          ...prev,
          detailsBySlug: {
            ...prev.detailsBySlug,
            [projectSlug]: {
              ...cur,
              todosByThreadId: { ...cur.todosByThreadId, [threadId]: todo },
            },
          },
        }
      })
      return
    }
    case 'reconciled': {
      for (const slug of event.changedProjectSlugs) {
        void loadProjectDetail(slug)
      }
      return
    }
    case 'project_notification': {
      updateProjectsStoreState((prev) => ({
        ...prev,
        recentNotification: event.notification,
      }))
      return
    }
    case 'pending_main_updates_changed': {
      const { projectSlug, updates } = event
      updateProjectsStoreState((prev) => {
        const cur = prev.detailsBySlug[projectSlug]
        return {
          ...prev,
          pendingMainUpdatesBySlug: {
            ...prev.pendingMainUpdatesBySlug,
            [projectSlug]: updates,
          },
          detailsBySlug: cur
            ? {
                ...prev.detailsBySlug,
                [projectSlug]: { ...cur, pendingMainUpdates: updates },
              }
            : prev.detailsBySlug,
        }
      })
      return
    }
    case 'p2p_grants_revoked':
    case 'approval_resolved':
    case 'thread_slept':
    case 'thread_woken':
    case 'main_wake_dispatched': {
      void loadProjectDetail(event.projectSlug)
      return
    }
    default:
      return
  }
}

export async function refreshProjectsList(): Promise<ProjectRecord[]> {
  const bridge = getProjectsBridge()
  if (!bridge) return []
  updateProjectsStoreState((prev) => ({ ...prev, loading: true, error: null }))
  try {
    const raw = await bridge.listProjects({ includeArchived: false })
    const projects = sortProjectsV2(Array.isArray(raw) ? raw : [])
    updateProjectsStoreState((prev) => ({
      ...prev,
      available: true,
      ready: true,
      loading: false,
      error: null,
      projects,
    }))
    await Promise.all(
      projects.map((p) => loadProjectDetail(p.slug).catch(() => null)),
    )
    return projects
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
  slug: string,
): Promise<ProjectDetailState | null> {
  const bridge = getProjectsBridge()
  if (!bridge || !slug) return null
  const existing = inflightDetails.get(slug)
  if (existing) return existing

  const task = (async (): Promise<ProjectDetailState | null> => {
    try {
      const info = await bridge.info({ projectSlug: slug })
      const prevDetail = state.detailsBySlug[slug]
      const detail: ProjectDetailState = {
        project: info.project,
        instructions: info.instructions ?? '',
        activeWork: info.activeWork ?? '',
        threads: info.threads ?? [],
        pendingProposals: info.pendingProposals ?? [],
        pendingP2PApprovals: info.pendingP2PApprovals ?? [],
        p2pGrants: info.p2pGrants ?? [],
        pendingMainUpdates:
          info.pendingMainUpdates ??
          state.pendingMainUpdatesBySlug[slug] ??
          prevDetail?.pendingMainUpdates ??
          [],
        todosByThreadId: prevDetail?.todosByThreadId ?? {},
        loadedAt: Date.now(),
        loading: false,
        error: null,
      }
      const hasWork =
        detail.threads.length > 0 || detail.pendingProposals.length > 0
      updateProjectsStoreState((prev) => {
        const touched = Boolean(prev.overviewTouchedBySlug[slug])
        const nextOverviewOpen = touched
          ? (prev.overviewOpenBySlug[slug] ?? hasWork)
          : hasWork
        const nextDetailErrors = { ...prev.detailErrorsBySlug }
        delete nextDetailErrors[slug]
        return {
          ...prev,
          projects: sortProjectsV2([
            ...prev.projects.filter((p) => p.slug !== info.project.slug),
            info.project,
          ]),
          detailsBySlug: { ...prev.detailsBySlug, [slug]: detail },
          pendingMainUpdatesBySlug: {
            ...prev.pendingMainUpdatesBySlug,
            [slug]: detail.pendingMainUpdates,
          },
          detailErrorsBySlug: nextDetailErrors,
          overviewOpenBySlug: {
            ...prev.overviewOpenBySlug,
            [slug]: nextOverviewOpen,
          },
        }
      })
      return detail
    } catch (cause) {
      const message = errorMessage(cause)
      updateProjectsStoreState((prev) => {
        const cur = prev.detailsBySlug[slug]
        return {
          ...prev,
          detailErrorsBySlug: { ...prev.detailErrorsBySlug, [slug]: message },
          ...(cur
            ? {
                detailsBySlug: {
                  ...prev.detailsBySlug,
                  [slug]: { ...cur, loading: false, error: message },
                },
              }
            : {}),
        }
      })
      return null
    } finally {
      inflightDetails.delete(slug)
    }
  })()

  inflightDetails.set(slug, task)
  return task
}

export function startProjectsStore(): void {
  if (started) return
  const bridge = getProjectsBridge()
  if (!bridge) {
    if (!state.ready) {
      state = { ...INITIAL_STATE, available: false, ready: true }
      emit()
    }
    return
  }
  started = true
  state = { ...state, available: true }
  unsubscribeEvent = bridge.onEvent(applyProjectsBridgeEvent)
  void refreshProjectsList()
}

export function stopProjectsStore(): void {
  unsubscribeEvent?.()
  unsubscribeEvent = null
  started = false
  inflightDetails.clear()
}

export function resetProjectsStoreForTest(): void {
  stopProjectsStore()
  state = INITIAL_STATE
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
  const cacheRef = useRef<{
    hasValue: boolean
    snap: ProjectsV2StoreState
    selector: (snap: ProjectsV2StoreState) => T
    isEqual: (a: T, b: T) => boolean
    value: T
  }>({
    hasValue: false,
    snap: INITIAL_STATE,
    selector,
    isEqual,
    value: undefined as T,
  })
  const getSnap = () => {
    const nextSnap = state
    const cache = cacheRef.current
    if (
      cache.hasValue &&
      cache.snap === nextSnap &&
      cache.selector === selector &&
      cache.isEqual === isEqual
    ) {
      return cache.value
    }
    const nextValue = selector(nextSnap)
    cache.snap = nextSnap
    cache.selector = selector
    cache.isEqual = isEqual
    if (cache.hasValue && isEqual(cache.value, nextValue)) {
      return cache.value
    }
    cache.value = nextValue
    cache.hasValue = true
    return nextValue
  }
  return useSyncExternalStore(subscribe, getSnap, getSnap)
}

export function setProjectOverviewOpen(slug: string, open: boolean): void {
  updateProjectsStoreState((prev) => ({
    ...prev,
    overviewOpenBySlug: { ...prev.overviewOpenBySlug, [slug]: open },
    overviewTouchedBySlug: { ...prev.overviewTouchedBySlug, [slug]: true },
  }))
}

export function setThreadTodoSummary(
  slug: string,
  threadId: string,
  todo: ProjectThreadTodoSummary | null,
): void {
  updateProjectsStoreState((prev) => {
    const cur = prev.detailsBySlug[slug]
    if (!cur) return prev
    return {
      ...prev,
      detailsBySlug: {
        ...prev.detailsBySlug,
        [slug]: {
          ...cur,
          todosByThreadId: { ...cur.todosByThreadId, [threadId]: todo },
        },
      },
    }
  })
}

export function consumeLocalPendingMainUpdates(
  slug: string,
  watermark: number,
): void {
  if (watermark <= 0) return
  updateProjectsStoreState((prev) => {
    const current =
      prev.pendingMainUpdatesBySlug[slug] ??
      prev.detailsBySlug[slug]?.pendingMainUpdates ??
      []
    const remaining = current.filter((item) => item.seq > watermark)
    if (remaining.length === current.length) return prev
    const curDetail = prev.detailsBySlug[slug]
    return {
      ...prev,
      pendingMainUpdatesBySlug: {
        ...prev.pendingMainUpdatesBySlug,
        [slug]: remaining,
      },
      detailsBySlug: curDetail
        ? {
            ...prev.detailsBySlug,
            [slug]: { ...curDetail, pendingMainUpdates: remaining },
          }
        : prev.detailsBySlug,
    }
  })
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

export function totalProjectsWaitingCount(
  snap: ProjectsV2StoreState,
  herdrTerminals?: readonly HerdrTerminal[],
): number {
  let total = 0
  for (const project of snap.projects) {
    const detail = snap.detailsBySlug[project.slug]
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
