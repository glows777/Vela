/**
 * Client store & RPC actions for Vela Projects v3 pure `Channel / Thread
 * Message Log`, active PR/URL subscriptions, presence view reporting, and
 * Main Messages-mode draft sync with `HerdrClientPresence`.
 */

import type { HerdrQueueAttachmentInput } from '../../shared/herdr.ts'
import type {
  ProjectAttachedOutput,
  ProjectDecisionSelection,
  ProjectMessage,
  ProjectMessageDeliveryMode,
  ProjectPresenceView,
  ProjectSubscriptionSummary,
  ProjectTargetQueueState,
  ProjectTurnStatus,
} from '../../shared/projects.ts'
import type {
  ProjectSendMessageResult,
  ProjectSubmitDecisionResult,
  ProjectsBridge,
  ProjectsBridgeEvent,
} from '../../shared/projects-bridge.ts'
import { formatProjectKey, type ProjectKey } from '../../shared/remote-hosts.ts'
import { setEphemeralHerdrDraftAddress } from '../components/composer-drafts.ts'
import { shallowEqual } from '../desktop-store.ts'
import { errorMessage } from '../errors.ts'
import { createExternalStore, splitProjectKey } from './project-key-helpers.ts'
import {
  discardTrackedProjectDraftsWithPrefix,
  getProjectMessageDraft,
  mergeProjectMessagePage,
  mergeProjectMessages,
  type ProjectMessageFeedState,
  projectDecisionBusyKey,
  projectMessageComposerDraftKey,
  pruneProjectMessagesStateEntries,
  type QuotedRootSnapshot,
  resetTrackedProjectDraftsForTest,
  resolveQuotedRootMessage,
  setProjectMainMessagesDraft,
  setProjectMessageDraft,
  trackProjectMessageDraftKey,
} from './project-messages-helpers.ts'
import { mergePendingDecisionMessages } from './project-store-reducers.ts'

export type { ProjectMessageFeedState, QuotedRootSnapshot }
export {
  getProjectMessageDraft,
  mergeProjectMessagePage,
  mergeProjectMessages,
  projectDecisionBusyKey,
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
  pendingDecisionsByProjectKey: Record<ProjectKey, ProjectMessage[]>
  submittingDecisionKeys: Record<string, true>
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
  pendingDecisionsByProjectKey: {},
  submittingDecisionKeys: {},
  subscriptionsByKey: {},
  turnStatusByKey: {},
  queueByKey: {},
}

const store = createExternalStore<ProjectMessagesStoreState>(INITIAL_STATE)
const inflightFeeds = new Map<string, Promise<ProjectMessage[]>>()
const inflightSubscriptions = new Map<
  string,
  Promise<ProjectSubscriptionSummary[]>
>()
const lastPresenceByKey = new Map<ProjectKey, string>()
const updateState = store.update

function getBridge(): ProjectsBridge | undefined {
  return typeof window === 'undefined' ? undefined : window.vela?.projects
}

function deleteKey<T>(
  record: Record<string, T>,
  key: string,
): Record<string, T> {
  if (!(key in record)) return record
  const next = { ...record }
  delete next[key]
  return next
}

function patchFeed(
  prev: ProjectMessagesStoreState,
  key: string,
  patch: Partial<ProjectMessageFeedState>,
): ProjectMessagesStoreState {
  const cur = prev.feedsByKey[key] ?? EMPTY_MESSAGE_FEED
  return {
    ...prev,
    feedsByKey: { ...prev.feedsByKey, [key]: { ...cur, ...patch } },
  }
}

function patchSub(
  prev: ProjectMessagesStoreState,
  projectKey: ProjectKey,
  patch: Partial<ProjectSubscriptionsState>,
): ProjectMessagesStoreState {
  const cur = prev.subscriptionsByKey[projectKey] ?? EMPTY_SUBSCRIPTIONS
  return {
    ...prev,
    subscriptionsByKey: {
      ...prev.subscriptionsByKey,
      [projectKey]: { ...cur, ...patch },
    },
  }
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
  updateState((prev) =>
    pruneProjectMessagesStateEntries(prev, prefix, (k) => k === projectKey),
  )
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
  updateState((prev) =>
    pruneProjectMessagesStateEntries(prev, hostPrefix, (k) =>
      k.startsWith(hostPrefix),
    ),
  )
}

export function refreshLoadedProjectMessagesForHost(hostId: string): void {
  const hostPrefix = `@${hostId}/`
  const cur = store.get()
  for (const feedKey of Object.keys(cur.feedsByKey)) {
    if (!feedKey.startsWith(hostPrefix)) continue
    const colonIdx = feedKey.indexOf(':')
    if (colonIdx <= hostPrefix.length) continue
    const target = feedKey.slice(colonIdx + 1)
    if (target) void loadProjectMessages(feedKey.slice(0, colonIdx), target)
  }
  for (const projectKey of Object.keys(cur.subscriptionsByKey)) {
    if (projectKey.startsWith(hostPrefix)) {
      void loadProjectSubscriptions(projectKey)
    }
  }
}

function clearTurnAndQueue(
  prev: ProjectMessagesStoreState,
  key: string,
): ProjectMessagesStoreState {
  const turnStatusByKey = deleteKey(prev.turnStatusByKey, key)
  const queueByKey = deleteKey(prev.queueByKey, key)
  return turnStatusByKey === prev.turnStatusByKey &&
    queueByKey === prev.queueByKey
    ? prev
    : { ...prev, turnStatusByKey, queueByKey }
}

export function applyProjectMessageEvent(event: ProjectsBridgeEvent): void {
  const feedKey = (projectSlug: string, target: string) =>
    projectMessageFeedKey(formatProjectKey(event.hostId, projectSlug), target)

  switch (event.type) {
    case 'project_message_appended': {
      const projectKey = formatProjectKey(event.hostId, event.projectSlug)
      const key = projectMessageFeedKey(projectKey, event.target)
      updateState((prev) => {
        const cur = prev.feedsByKey[key] ?? EMPTY_MESSAGE_FEED
        const next = patchFeed(prev, key, {
          messages: mergeProjectMessages(cur.messages, [event.message]),
        })
        if (event.target !== 'channel') return next
        const hasDecisionUpdate =
          (event.message.decisions?.length ?? 0) > 0 ||
          event.message.decisionResolution !== undefined
        if (!hasDecisionUpdate) return next
        const curPending = prev.pendingDecisionsByProjectKey[projectKey] ?? []
        return {
          ...next,
          pendingDecisionsByProjectKey: {
            ...next.pendingDecisionsByProjectKey,
            [projectKey]: mergePendingDecisionMessages(curPending, [
              event.message,
            ]),
          },
        }
      })
      return
    }
    case 'project_messages_replaced': {
      const projectKey = formatProjectKey(event.hostId, event.projectSlug)
      const key = projectMessageFeedKey(projectKey, event.target)
      updateState((prev) => {
        const replaced = mergeProjectMessages([], event.messages)
        const pendingDecisionsByProjectKey =
          event.target === 'channel'
            ? {
                ...prev.pendingDecisionsByProjectKey,
                [projectKey]: mergePendingDecisionMessages(
                  event.hasMore
                    ? (prev.pendingDecisionsByProjectKey[projectKey] ?? [])
                    : [],
                  replaced,
                ),
              }
            : prev.pendingDecisionsByProjectKey
        return {
          ...clearTurnAndQueue(prev, key),
          pendingDecisionsByProjectKey,
          feedsByKey: {
            ...prev.feedsByKey,
            [key]: {
              messages: replaced,
              hasMore: event.hasMore,
              loading: false,
              loadingEarlier: false,
              loaded: true,
              error: null,
            },
          },
        }
      })
      return
    }
    case 'project_queue_changed': {
      const key = feedKey(event.projectSlug, event.target)
      updateState((prev) => {
        if (event.queue.items.length === 0 && !event.queue.paused) {
          const queueByKey = deleteKey(prev.queueByKey, key)
          return queueByKey === prev.queueByKey ? prev : { ...prev, queueByKey }
        }
        return {
          ...prev,
          queueByKey: { ...prev.queueByKey, [key]: event.queue },
        }
      })
      return
    }
    case 'project_subscriptions_changed': {
      const projectKey = formatProjectKey(event.hostId, event.projectSlug)
      updateState((prev) =>
        patchSub(prev, projectKey, {
          items: [...event.subscriptions],
          loading: false,
          loaded: true,
          error: null,
        }),
      )
      return
    }
    case 'project_turn_state_changed': {
      const key = feedKey(event.projectSlug, event.target)
      updateState((prev) => {
        const cur = prev.turnStatusByKey[key]
        if (cur && event.status.updatedAt < cur.updatedAt) return prev
        return {
          ...prev,
          turnStatusByKey: { ...prev.turnStatusByKey, [key]: event.status },
        }
      })
      return
    }
    case 'main_launched':
    case 'main_handed_off':
    case 'thread_resolved': {
      const key = feedKey(
        event.projectSlug,
        event.type === 'thread_resolved' ? event.thread.id : 'channel',
      )
      updateState((prev) => clearTurnAndQueue(prev, key))
      return
    }
    case 'project_deleted':
      clearProjectMessageEntries(formatProjectKey(event.hostId, event.slug))
      return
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
      return cur.loaded && !cur.loading && !cur.loadingEarlier
        ? prev
        : patchFeed(prev, key, {
            loading: false,
            loadingEarlier: false,
            loaded: true,
          })
    })
    return store.get().feedsByKey[key]?.messages ?? []
  }

  const reqKey = `${key}:${opts?.beforeMessageId ?? ''}:${opts?.aroundMessageId ?? ''}`
  const existing = inflightFeeds.get(reqKey)
  if (existing) return existing

  const isPagination = Boolean(opts?.beforeMessageId)
  updateState((prev) =>
    patchFeed(prev, key, {
      loading: !isPagination,
      loadingEarlier: isPagination,
      error: null,
    }),
  )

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
        let turnStatusByKey = prev.turnStatusByKey
        let queueByKey = prev.queueByKey
        if (!isPagination) {
          const prevStatus = prev.turnStatusByKey[key]
          if (res?.turnStatus) {
            if (
              !prevStatus ||
              res.turnStatus.updatedAt >= prevStatus.updatedAt
            ) {
              turnStatusByKey = { ...turnStatusByKey, [key]: res.turnStatus }
            }
          } else if (prevStatus && prevStatus.updatedAt < reqStartedAt) {
            turnStatusByKey = deleteKey(turnStatusByKey, key)
          }
          if (res?.queue) {
            queueByKey =
              res.queue.items.length === 0 && !res.queue.paused
                ? deleteKey(queueByKey, key)
                : { ...queueByKey, [key]: res.queue }
          }
        }
        const pendingDecisionsByProjectKey =
          target === 'channel' && Array.isArray(res?.pendingDecisionMessages)
            ? {
                ...prev.pendingDecisionsByProjectKey,
                [normalizedKey]: mergePendingDecisionMessages(
                  res.pendingDecisionMessages,
                  nextPage.messages,
                ),
              }
            : prev.pendingDecisionsByProjectKey
        return {
          ...prev,
          pendingDecisionsByProjectKey,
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
          turnStatusByKey,
          queueByKey,
        }
      })
      return merged
    } catch (cause) {
      updateState((prev) =>
        patchFeed(prev, key, {
          loading: false,
          loadingEarlier: false,
          loaded: true,
          error: errorMessage(cause),
        }),
      )
      return store.get().feedsByKey[key]?.messages ?? []
    } finally {
      inflightFeeds.delete(reqKey)
    }
  })()

  inflightFeeds.set(reqKey, task)
  return task
}

type SendProjectMessageOptions = {
  quoteMessageId?: string
  attachedOutputs?: ProjectAttachedOutput[]
  attachments?: HerdrQueueAttachmentInput[]
  deliveryMode?: ProjectMessageDeliveryMode
}

export async function sendProjectMessageWithDeliveryV3(
  projectKey: ProjectKey,
  target: 'channel' | string,
  content: string,
  opts?: SendProjectMessageOptions,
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
    ...(opts?.attachedOutputs?.length
      ? { attachedOutputs: opts.attachedOutputs }
      : {}),
    ...(opts?.attachments?.length ? { attachments: opts.attachments } : {}),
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
    const key = projectMessageFeedKey(
      formatProjectKey(hostId, projectSlug),
      target,
    )
    updateState((prev) => {
      const cur = prev.queueByKey[key]
      if (cur?.items.some((item) => item.id === res.queuedItem!.id)) return prev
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
  opts?: SendProjectMessageOptions,
): Promise<ProjectMessage> {
  return (
    await sendProjectMessageWithDeliveryV3(projectKey, target, content, opts)
  ).message!
}

export async function ensureProjectMessageLoaded(
  projectKey: ProjectKey,
  target: string,
  messageId: string,
  maxPages = 20,
): Promise<boolean> {
  if (!projectKey || !target || !messageId) return false
  const { key: normalizedKey } = splitProjectKey(projectKey)
  const feedKey = projectMessageFeedKey(normalizedKey, target)
  const hasMessage = () =>
    (store.get().feedsByKey[feedKey]?.messages ?? []).some(
      (m) => m.id === messageId,
    )
  if (hasMessage()) return true
  if (!store.get().feedsByKey[feedKey]?.loaded) {
    await loadProjectMessages(projectKey, target)
    if (hasMessage()) return true
  }
  for (let page = 0; page < maxPages; page++) {
    const feed = store.get().feedsByKey[feedKey]
    if (!feed?.hasMore || feed.messages.length === 0) break
    const oldestId = feed.messages[0]!.id
    await loadProjectMessages(projectKey, target, {
      beforeMessageId: oldestId,
    })
    if (hasMessage()) return true
    const nextOldestId = store.get().feedsByKey[feedKey]?.messages[0]?.id
    if (!nextOldestId || nextOldestId === oldestId) break
  }
  return hasMessage()
}

export async function submitProjectDecisionV3(
  projectKey: ProjectKey,
  messageId: string,
  selections: ProjectDecisionSelection[],
): Promise<ProjectSubmitDecisionResult> {
  const bridge = getBridge()
  if (!bridge || typeof bridge.submitProjectDecision !== 'function') {
    throw new Error('Projects decision submission is unavailable.')
  }
  const { hostId, projectSlug } = splitProjectKey(projectKey)
  const busyKey = projectDecisionBusyKey(projectKey, messageId)
  if (store.get().submittingDecisionKeys[busyKey]) {
    throw new Error('Decision submission is already in progress.')
  }
  updateState((prev) => ({
    ...prev,
    submittingDecisionKeys: { ...prev.submittingDecisionKeys, [busyKey]: true },
  }))
  try {
    const res = await bridge.submitProjectDecision({
      projectSlug,
      messageId,
      selections,
      ...(hostId ? { hostId } : {}),
    })
    applyProjectMessageEvent({
      type: 'project_message_appended',
      projectSlug,
      target: 'channel',
      message: res.message,
      ...(hostId ? { hostId } : {}),
    })
    applyProjectMessageEvent({
      type: 'project_message_appended',
      projectSlug,
      target: 'channel',
      message: res.replyMessage,
      ...(hostId ? { hostId } : {}),
    })
    return res
  } finally {
    updateState((prev) => {
      const nextBusy = deleteKey(prev.submittingDecisionKeys, busyKey)
      return nextBusy === prev.submittingDecisionKeys
        ? prev
        : { ...prev, submittingDecisionKeys: nextBusy }
    })
  }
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
      return cur.loaded && !cur.loading
        ? prev
        : patchSub(prev, normalizedKey, { loading: false, loaded: true })
    })
    return store.get().subscriptionsByKey[normalizedKey]?.items ?? []
  }

  const reqKey = `${normalizedKey}:${threadId ?? '*'}`
  const existing = inflightSubscriptions.get(reqKey)
  if (existing) return existing

  updateState((prev) =>
    patchSub(prev, normalizedKey, { loading: true, error: null }),
  )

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
        return patchSub(prev, normalizedKey, {
          items: threadId
            ? [...cur.items.filter((s) => s.threadId !== threadId), ...incoming]
            : incoming,
          loading: false,
          loaded: true,
          error: null,
        })
      })
      return store.get().subscriptionsByKey[normalizedKey]?.items ?? incoming
    } catch (cause) {
      updateState((prev) =>
        patchSub(prev, normalizedKey, {
          loading: false,
          loaded: true,
          error: errorMessage(cause),
        }),
      )
      return store.get().subscriptionsByKey[normalizedKey]?.items ?? []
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
  store.reset()
}

export const getProjectMessagesSnapshotForTest = store.get

export function useProjectMessagesSelector<T>(
  selector: (snap: ProjectMessagesStoreState) => T,
  isEqual: (a: T, b: T) => boolean = shallowEqual,
): T {
  return store.useSelector(selector, isEqual)
}
