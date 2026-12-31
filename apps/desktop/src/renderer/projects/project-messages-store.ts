/**
 * Client store & RPC actions for Vela Projects v3 pure `Channel / Thread
 * Message Log`, active PR/URL subscriptions, presence view reporting, and
 * Main Messages-mode draft sync with `HerdrClientPresence` (`setDraftTerminals`).
 *
 * All maps and drafts are keyed by composite `ProjectKey` (`<slug>` local,
 * `@<hostId>/<slug>` remote) so same-slug projects across hosts never collide.
 */

import type { HerdrQueueAttachmentInput } from '../../shared/herdr.ts'
import type {
  ProjectAttachedOutput,
  ProjectMessage,
  ProjectMessageDeliveryMode,
  ProjectPresenceView,
  ProjectSubscriptionSummary,
  ProjectTargetQueueState,
  ProjectTurnStatus,
} from '../../shared/projects.ts'
import type {
  ProjectSendMessageResult,
  ProjectsBridge,
  ProjectsBridgeEvent,
} from '../../shared/projects-bridge.ts'
import { formatProjectKey, type ProjectKey } from '../../shared/remote-hosts.ts'
import { setEphemeralHerdrDraftAddress } from '../components/composer-drafts.ts'
import { shallowEqual } from '../desktop-store.ts'
import { errorMessage } from '../errors.ts'
import {
  splitProjectKey,
  useCachedExternalStore,
} from './project-key-helpers.ts'
import {
  discardTrackedProjectDraftsWithPrefix,
  getProjectMessageDraft,
  mergeProjectMessagePage,
  mergeProjectMessages,
  type ProjectMessageFeedState,
  projectMessageComposerDraftKey,
  type QuotedRootSnapshot,
  resetTrackedProjectDraftsForTest,
  resolveQuotedRootMessage,
  setProjectMainMessagesDraft,
  setProjectMessageDraft,
  trackProjectMessageDraftKey,
} from './project-messages-helpers.ts'

export type { ProjectMessageFeedState, QuotedRootSnapshot }
export {
  getProjectMessageDraft,
  mergeProjectMessagePage,
  mergeProjectMessages,
  projectMessageComposerDraftKey,
  resolveQuotedRootMessage,
  setProjectMainMessagesDraft,
  setProjectMessageDraft,
  trackProjectMessageDraftKey,
}

type ProjectSubscriptionsState = {
  items: ProjectSubscriptionSummary[]
  loading: boolean
  loaded: boolean
  error: string | null
}

export type ProjectMessagesStoreState = {
  feedsByKey: Record<string, ProjectMessageFeedState>
  subscriptionsByKey: Record<ProjectKey, ProjectSubscriptionsState>
  turnStatusByKey: Record<string, ProjectTurnStatus>
  queueByKey: Record<string, ProjectTargetQueueState>
}

export const EMPTY_MESSAGE_FEED: ProjectMessageFeedState = {
  messages: [],
  hasMore: false,
  loading: false,
  loadingEarlier: false,
  loaded: false,
  error: null,
}

export const EMPTY_SUBSCRIPTIONS: ProjectSubscriptionsState = {
  items: [],
  loading: false,
  loaded: false,
  error: null,
}

const INITIAL_STATE: ProjectMessagesStoreState = {
  feedsByKey: {},
  subscriptionsByKey: {},
  turnStatusByKey: {},
  queueByKey: {},
}

let state: ProjectMessagesStoreState = INITIAL_STATE
const listeners = new Set<() => void>()
const inflightFeeds = new Map<string, Promise<ProjectMessage[]>>()
const inflightSubscriptions = new Map<
  string,
  Promise<ProjectSubscriptionSummary[]>
>()
const lastPresenceByKey = new Map<ProjectKey, string>()

function emit(): void {
  for (const listener of [...listeners]) listener()
}

function updateState(
  updater: (prev: ProjectMessagesStoreState) => ProjectMessagesStoreState,
): void {
  const next = updater(state)
  if (next === state) return
  state = next
  emit()
}

function getBridge(): ProjectsBridge | undefined {
  if (typeof window === 'undefined') return undefined
  return window.vela?.projects
}

export function projectMessageFeedKey(
  projectKey: ProjectKey,
  target: string,
): string {
  return `${projectKey}:${target}`
}

function clearProjectMessageEntries(projectKey: ProjectKey): void {
  lastPresenceByKey.delete(projectKey)
  setEphemeralHerdrDraftAddress(`project-main:${projectKey}`, null)
  const prefix = `${projectKey}:`
  discardTrackedProjectDraftsWithPrefix(prefix)
  updateState((prev) => {
    let changed = false
    const nextFeeds: Record<string, ProjectMessageFeedState> = {}
    for (const [k, v] of Object.entries(prev.feedsByKey)) {
      if (k.startsWith(prefix)) changed = true
      else nextFeeds[k] = v
    }
    const nextTurnStatus: Record<string, ProjectTurnStatus> = {}
    for (const [k, v] of Object.entries(prev.turnStatusByKey)) {
      if (k.startsWith(prefix)) changed = true
      else nextTurnStatus[k] = v
    }
    const nextQueues: Record<string, ProjectTargetQueueState> = {}
    for (const [k, v] of Object.entries(prev.queueByKey)) {
      if (k.startsWith(prefix)) changed = true
      else nextQueues[k] = v
    }
    const nextSubs = { ...prev.subscriptionsByKey }
    if (projectKey in nextSubs) {
      delete nextSubs[projectKey]
      changed = true
    }
    if (!changed) return prev
    return {
      feedsByKey: nextFeeds,
      subscriptionsByKey: nextSubs,
      turnStatusByKey: nextTurnStatus,
      queueByKey: nextQueues,
    }
  })
}

export function clearProjectMessagesForHost(hostId: string): void {
  const hostPrefix = `@${hostId}/`
  discardTrackedProjectDraftsWithPrefix(hostPrefix)
  for (const key of [...lastPresenceByKey.keys()]) {
    if (key.startsWith(hostPrefix)) {
      lastPresenceByKey.delete(key)
      setEphemeralHerdrDraftAddress(`project-main:${key}`, null)
    }
  }
  updateState((prev) => {
    let changed = false
    const nextFeeds: Record<string, ProjectMessageFeedState> = {}
    for (const [k, v] of Object.entries(prev.feedsByKey)) {
      if (k.startsWith(hostPrefix)) changed = true
      else nextFeeds[k] = v
    }
    const nextTurnStatus: Record<string, ProjectTurnStatus> = {}
    for (const [k, v] of Object.entries(prev.turnStatusByKey)) {
      if (k.startsWith(hostPrefix)) changed = true
      else nextTurnStatus[k] = v
    }
    const nextQueues: Record<string, ProjectTargetQueueState> = {}
    for (const [k, v] of Object.entries(prev.queueByKey)) {
      if (k.startsWith(hostPrefix)) changed = true
      else nextQueues[k] = v
    }
    const nextSubs: Record<ProjectKey, ProjectSubscriptionsState> = {}
    for (const [k, v] of Object.entries(prev.subscriptionsByKey)) {
      if (k.startsWith(hostPrefix)) changed = true
      else nextSubs[k] = v
    }
    if (!changed) return prev
    return {
      feedsByKey: nextFeeds,
      subscriptionsByKey: nextSubs,
      turnStatusByKey: nextTurnStatus,
      queueByKey: nextQueues,
    }
  })
}

export function refreshLoadedProjectMessagesForHost(hostId: string): void {
  const hostPrefix = `@${hostId}/`
  const snap = state
  for (const feedKey of Object.keys(snap.feedsByKey)) {
    if (!feedKey.startsWith(hostPrefix)) continue
    const colonIdx = feedKey.indexOf(':')
    if (colonIdx <= hostPrefix.length) continue
    const projectKey = feedKey.slice(0, colonIdx)
    const target = feedKey.slice(colonIdx + 1)
    if (target) void loadProjectMessages(projectKey, target)
  }
  for (const projectKey of Object.keys(snap.subscriptionsByKey)) {
    if (!projectKey.startsWith(hostPrefix)) continue
    void loadProjectSubscriptions(projectKey)
  }
}

export function applyProjectMessageEvent(event: ProjectsBridgeEvent): void {
  if (event.type === 'project_message_appended') {
    const projectKey = formatProjectKey(event.hostId, event.projectSlug)
    const key = projectMessageFeedKey(projectKey, event.target)
    updateState((prev) => {
      const cur = prev.feedsByKey[key] ?? EMPTY_MESSAGE_FEED
      return {
        ...prev,
        feedsByKey: {
          ...prev.feedsByKey,
          [key]: {
            ...cur,
            messages: mergeProjectMessages(cur.messages, [event.message]),
          },
        },
      }
    })
    return
  }

  if (event.type === 'project_messages_replaced') {
    const projectKey = formatProjectKey(event.hostId, event.projectSlug)
    const key = projectMessageFeedKey(projectKey, event.target)
    updateState((prev) => {
      const nextTurnStatus = { ...prev.turnStatusByKey }
      delete nextTurnStatus[key]
      const nextQueues = { ...prev.queueByKey }
      delete nextQueues[key]
      return {
        ...prev,
        feedsByKey: {
          ...prev.feedsByKey,
          [key]: {
            messages: mergeProjectMessages([], event.messages),
            hasMore: event.hasMore,
            loading: false,
            loadingEarlier: false,
            loaded: true,
            error: null,
          },
        },
        turnStatusByKey: nextTurnStatus,
        queueByKey: nextQueues,
      }
    })
    return
  }

  if (event.type === 'project_queue_changed') {
    const projectKey = formatProjectKey(event.hostId, event.projectSlug)
    const key = projectMessageFeedKey(projectKey, event.target)
    updateState((prev) => {
      if (event.queue.items.length === 0 && !event.queue.paused) {
        if (!(key in prev.queueByKey)) return prev
        const nextQueues = { ...prev.queueByKey }
        delete nextQueues[key]
        return { ...prev, queueByKey: nextQueues }
      }
      return {
        ...prev,
        queueByKey: {
          ...prev.queueByKey,
          [key]: event.queue,
        },
      }
    })
    return
  }

  if (event.type === 'project_subscriptions_changed') {
    const projectKey = formatProjectKey(event.hostId, event.projectSlug)
    updateState((prev) => ({
      ...prev,
      subscriptionsByKey: {
        ...prev.subscriptionsByKey,
        [projectKey]: {
          items: [...event.subscriptions],
          loading: false,
          loaded: true,
          error: null,
        },
      },
    }))
    return
  }

  if (event.type === 'project_turn_state_changed') {
    const projectKey = formatProjectKey(event.hostId, event.projectSlug)
    const key = projectMessageFeedKey(projectKey, event.target)
    updateState((prev) => {
      const cur = prev.turnStatusByKey[key]
      if (cur && event.status.updatedAt < cur.updatedAt) return prev
      return {
        ...prev,
        turnStatusByKey: {
          ...prev.turnStatusByKey,
          [key]: event.status,
        },
      }
    })
    return
  }

  if (
    event.type === 'main_launched' ||
    event.type === 'main_handed_off' ||
    event.type === 'thread_resolved'
  ) {
    const projectKey = formatProjectKey(event.hostId, event.projectSlug)
    const target =
      event.type === 'thread_resolved' ? event.thread.id : 'channel'
    const key = projectMessageFeedKey(projectKey, target)
    updateState((prev) => {
      if (!(key in prev.turnStatusByKey) && !(key in prev.queueByKey)) {
        return prev
      }
      const nextTurnStatus = { ...prev.turnStatusByKey }
      delete nextTurnStatus[key]
      const nextQueues = { ...prev.queueByKey }
      delete nextQueues[key]
      return {
        ...prev,
        turnStatusByKey: nextTurnStatus,
        queueByKey: nextQueues,
      }
    })
    return
  }

  if (event.type === 'project_deleted') {
    clearProjectMessageEntries(formatProjectKey(event.hostId, event.slug))
  }
}

export async function loadProjectMessages(
  projectKey: ProjectKey,
  target = 'channel',
  opts?: {
    limit?: number
    beforeMessageId?: string
    aroundMessageId?: string
  },
): Promise<ProjectMessage[]> {
  if (!projectKey || !target) return []
  const {
    hostId,
    projectSlug,
    key: normalizedKey,
  } = splitProjectKey(projectKey)
  const key = projectMessageFeedKey(normalizedKey, target)
  const bridge = getBridge()
  if (!bridge || typeof bridge.listMessages !== 'function') {
    updateState((prev) => {
      const cur = prev.feedsByKey[key] ?? EMPTY_MESSAGE_FEED
      if (cur.loaded && !cur.loading && !cur.loadingEarlier) return prev
      return {
        ...prev,
        feedsByKey: {
          ...prev.feedsByKey,
          [key]: {
            ...cur,
            loading: false,
            loadingEarlier: false,
            loaded: true,
          },
        },
      }
    })
    return state.feedsByKey[key]?.messages ?? []
  }

  const reqKey = `${key}:${opts?.beforeMessageId ?? ''}:${opts?.aroundMessageId ?? ''}`
  const existing = inflightFeeds.get(reqKey)
  if (existing) return existing

  const isPagination = Boolean(opts?.beforeMessageId)
  updateState((prev) => {
    const cur = prev.feedsByKey[key] ?? EMPTY_MESSAGE_FEED
    return {
      ...prev,
      feedsByKey: {
        ...prev.feedsByKey,
        [key]: {
          ...cur,
          loading: !isPagination,
          loadingEarlier: isPagination,
          error: null,
        },
      },
    }
  })

  const reqStartedAt = Date.now()
  const task = (async (): Promise<ProjectMessage[]> => {
    try {
      const res = await bridge.listMessages({
        projectSlug,
        target,
        ...(hostId ? { hostId } : {}),
        ...(opts?.limit !== undefined ? { limit: opts.limit } : {}),
        ...(opts?.beforeMessageId
          ? { beforeMessageId: opts.beforeMessageId }
          : {}),
        ...(opts?.aroundMessageId
          ? { aroundMessageId: opts.aroundMessageId }
          : {}),
      })
      const fetched = Array.isArray(res?.messages) ? res.messages : []
      let merged: ProjectMessage[] = fetched
      updateState((prev) => {
        const cur = prev.feedsByKey[key] ?? EMPTY_MESSAGE_FEED
        const nextPage = mergeProjectMessagePage(cur, fetched, {
          isPagination,
          hasMore: Boolean(res?.hasMore),
        })
        merged = nextPage.messages
        let nextTurnStatus = prev.turnStatusByKey
        let nextQueues = prev.queueByKey
        if (!isPagination) {
          const existingStatus = prev.turnStatusByKey[key]
          if (res?.turnStatus) {
            if (
              !existingStatus ||
              res.turnStatus.updatedAt >= existingStatus.updatedAt
            ) {
              nextTurnStatus = {
                ...prev.turnStatusByKey,
                [key]: res.turnStatus,
              }
            }
          } else if (
            existingStatus &&
            existingStatus.updatedAt < reqStartedAt
          ) {
            nextTurnStatus = { ...prev.turnStatusByKey }
            delete nextTurnStatus[key]
          }
          if (res?.queue) {
            if (res.queue.items.length === 0 && !res.queue.paused) {
              if (key in nextQueues) {
                nextQueues = { ...nextQueues }
                delete nextQueues[key]
              }
            } else {
              nextQueues = { ...nextQueues, [key]: res.queue }
            }
          }
        }
        return {
          ...prev,
          feedsByKey: {
            ...prev.feedsByKey,
            [key]: {
              messages: nextPage.messages,
              hasMore: nextPage.hasMore,
              loading: false,
              loadingEarlier: false,
              loaded: true,
              error: null,
            },
          },
          turnStatusByKey: nextTurnStatus,
          queueByKey: nextQueues,
        }
      })
      return merged
    } catch (cause) {
      const msg = errorMessage(cause)
      updateState((prev) => {
        const cur = prev.feedsByKey[key] ?? EMPTY_MESSAGE_FEED
        return {
          ...prev,
          feedsByKey: {
            ...prev.feedsByKey,
            [key]: {
              ...cur,
              loading: false,
              loadingEarlier: false,
              loaded: true,
              error: msg,
            },
          },
        }
      })
      return state.feedsByKey[key]?.messages ?? []
    } finally {
      inflightFeeds.delete(reqKey)
    }
  })()

  inflightFeeds.set(reqKey, task)
  return task
}

export async function sendProjectMessageWithDeliveryV3(
  projectKey: ProjectKey,
  target: 'channel' | string,
  content: string,
  opts?: {
    quoteMessageId?: string
    attachedOutputs?: ProjectAttachedOutput[]
    attachments?: HerdrQueueAttachmentInput[]
    deliveryMode?: ProjectMessageDeliveryMode
  },
): Promise<ProjectSendMessageResult> {
  const bridge = getBridge()
  if (!bridge || typeof bridge.sendMessage !== 'function') {
    throw new Error('Projects messaging runtime is unavailable.')
  }
  const { hostId, projectSlug } = splitProjectKey(projectKey)
  const res = await bridge.sendMessage({
    projectSlug,
    target,
    content,
    ...(hostId ? { hostId } : {}),
    ...(opts?.quoteMessageId ? { quoteMessageId: opts.quoteMessageId } : {}),
    ...(opts?.attachedOutputs && opts.attachedOutputs.length > 0
      ? { attachedOutputs: opts.attachedOutputs }
      : {}),
    ...(opts?.attachments && opts.attachments.length > 0
      ? { attachments: opts.attachments }
      : {}),
    ...(opts?.deliveryMode ? { deliveryMode: opts.deliveryMode } : {}),
  })
  if (res.message) {
    applyProjectMessageEvent({
      type: 'project_message_appended',
      projectSlug,
      target,
      message: res.message,
      ...(hostId ? { hostId } : {}),
    })
  } else if (res.delivery === 'queued' && res.queuedItem) {
    const normalizedKey = formatProjectKey(hostId, projectSlug)
    const key = projectMessageFeedKey(normalizedKey, target)
    updateState((prev) => {
      const cur = prev.queueByKey[key]
      if (cur?.items.some((item) => item.id === res.queuedItem!.id)) {
        return prev
      }
      return {
        ...prev,
        queueByKey: {
          ...prev.queueByKey,
          [key]: {
            projectSlug,
            target,
            items: [...(cur?.items ?? []), res.queuedItem!],
            paused: cur?.paused ?? false,
            ...(cur?.pausedReason ? { pausedReason: cur.pausedReason } : {}),
            ...(cur?.lastError ? { lastError: cur.lastError } : {}),
          },
        },
      }
    })
  }
  return res
}

export async function sendProjectMessageV3(
  projectKey: ProjectKey,
  target: 'channel' | string,
  content: string,
  opts?: {
    quoteMessageId?: string
    attachedOutputs?: ProjectAttachedOutput[]
    attachments?: HerdrQueueAttachmentInput[]
    deliveryMode?: ProjectMessageDeliveryMode
  },
): Promise<ProjectMessage> {
  const res = await sendProjectMessageWithDeliveryV3(
    projectKey,
    target,
    content,
    opts,
  )
  return res.message!
}

export async function loadProjectSubscriptions(
  projectKey: ProjectKey,
  threadId?: string,
): Promise<ProjectSubscriptionSummary[]> {
  if (!projectKey) return []
  const {
    hostId,
    projectSlug,
    key: normalizedKey,
  } = splitProjectKey(projectKey)
  const bridge = getBridge()
  if (!bridge || typeof bridge.listSubscriptions !== 'function') {
    updateState((prev) => {
      const cur = prev.subscriptionsByKey[normalizedKey] ?? EMPTY_SUBSCRIPTIONS
      if (cur.loaded && !cur.loading) return prev
      return {
        ...prev,
        subscriptionsByKey: {
          ...prev.subscriptionsByKey,
          [normalizedKey]: { ...cur, loading: false, loaded: true },
        },
      }
    })
    return state.subscriptionsByKey[normalizedKey]?.items ?? []
  }

  const reqKey = `${normalizedKey}:${threadId ?? '*'}`
  const existing = inflightSubscriptions.get(reqKey)
  if (existing) return existing

  updateState((prev) => {
    const cur = prev.subscriptionsByKey[normalizedKey] ?? EMPTY_SUBSCRIPTIONS
    return {
      ...prev,
      subscriptionsByKey: {
        ...prev.subscriptionsByKey,
        [normalizedKey]: { ...cur, loading: true, error: null },
      },
    }
  })

  const task = (async (): Promise<ProjectSubscriptionSummary[]> => {
    try {
      const res = await bridge.listSubscriptions({
        projectSlug,
        ...(hostId ? { hostId } : {}),
        ...(threadId ? { threadId } : {}),
      })
      const incoming = Array.isArray(res?.subscriptions)
        ? res.subscriptions
        : []
      updateState((prev) => {
        const cur =
          prev.subscriptionsByKey[normalizedKey] ?? EMPTY_SUBSCRIPTIONS
        const items = threadId
          ? [...cur.items.filter((s) => s.threadId !== threadId), ...incoming]
          : incoming
        return {
          ...prev,
          subscriptionsByKey: {
            ...prev.subscriptionsByKey,
            [normalizedKey]: {
              items,
              loading: false,
              loaded: true,
              error: null,
            },
          },
        }
      })
      return state.subscriptionsByKey[normalizedKey]?.items ?? incoming
    } catch (cause) {
      const msg = errorMessage(cause)
      updateState((prev) => {
        const cur =
          prev.subscriptionsByKey[normalizedKey] ?? EMPTY_SUBSCRIPTIONS
        return {
          ...prev,
          subscriptionsByKey: {
            ...prev.subscriptionsByKey,
            [normalizedKey]: {
              ...cur,
              loading: false,
              loaded: true,
              error: msg,
            },
          },
        }
      })
      return state.subscriptionsByKey[normalizedKey]?.items ?? []
    } finally {
      inflightSubscriptions.delete(reqKey)
    }
  })()

  inflightSubscriptions.set(reqKey, task)
  return task
}

export function reportProjectPresenceView(
  projectKey: ProjectKey,
  input: {
    view: ProjectPresenceView
    threadId?: string | null
    hasMainDraft?: boolean
  },
  opts?: { force?: boolean },
): void {
  if (!projectKey) return
  const bridge = getBridge()
  if (!bridge || typeof bridge.setPresenceView !== 'function') return
  const {
    hostId,
    projectSlug,
    key: normalizedKey,
  } = splitProjectKey(projectKey)
  const key = `${input.view}|${input.threadId ?? ''}|${input.hasMainDraft ?? ''}`
  if (!opts?.force && lastPresenceByKey.get(normalizedKey) === key) return
  lastPresenceByKey.set(normalizedKey, key)
  void bridge
    .setPresenceView({
      projectSlug,
      ...(hostId ? { hostId } : {}),
      view: input.view,
      ...(input.threadId !== undefined ? { threadId: input.threadId } : {}),
      ...(input.hasMainDraft !== undefined
        ? { hasMainDraft: input.hasMainDraft }
        : {}),
    })
    .catch(() => {
      if (lastPresenceByKey.get(normalizedKey) === key) {
        lastPresenceByKey.delete(normalizedKey)
      }
    })
}

export function resetProjectMessagesStoreForTest(): void {
  resetTrackedProjectDraftsForTest()
  lastPresenceByKey.clear()
  inflightFeeds.clear()
  inflightSubscriptions.clear()
  state = INITIAL_STATE
  listeners.clear()
}

export function getProjectMessagesSnapshotForTest(): ProjectMessagesStoreState {
  return state
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function useProjectMessagesSelector<T>(
  selector: (snap: ProjectMessagesStoreState) => T,
  isEqual: (a: T, b: T) => boolean = shallowEqual,
): T {
  return useCachedExternalStore(
    subscribe,
    () => state,
    INITIAL_STATE,
    selector,
    isEqual,
  )
}
