/**
 * Client store & RPC actions for Vela Projects v3 pure `Channel / Thread
 * Message Log`, active PR/URL subscriptions, presence view reporting, and
 * Main Messages-mode draft sync with `HerdrClientPresence` (`setDraftTerminals`).
 *
 * All maps and drafts are keyed by composite `ProjectKey` (`<slug>` local,
 * `@<hostId>/<slug>` remote) so same-slug projects across hosts never collide.
 */

import { useCallback, useEffect, useMemo } from 'react'
import type { HerdrQueueAttachmentInput } from '../../shared/herdr.ts'
import type {
  ProjectAttachedOutput,
  ProjectMessage,
  ProjectPresenceView,
  ProjectSubscriptionSummary,
  ProjectThreadRef,
  ProjectTurnStatus,
} from '../../shared/projects.ts'
import type {
  ProjectsBridge,
  ProjectsBridgeEvent,
} from '../../shared/projects-bridge.ts'
import { formatProjectKey, type ProjectKey } from '../../shared/remote-hosts.ts'
import {
  clearEphemeralHerdrDraftAddresses,
  composerDraft,
  discardComposerDraft,
  setEphemeralHerdrDraftAddress,
} from '../components/composer-drafts.ts'
import { shallowEqual } from '../desktop-store.ts'
import { errorMessage } from '../errors.ts'
import {
  splitProjectKey,
  useCachedExternalStore,
} from './project-key-helpers.ts'
import {
  mergeProjectMessagePage,
  mergeProjectMessages,
  type ProjectMessageFeedState,
  type QuotedRootSnapshot,
  resolveQuotedRootMessage,
} from './project-messages-helpers.ts'

export type { ProjectMessageFeedState, QuotedRootSnapshot }
export {
  mergeProjectMessagePage,
  mergeProjectMessages,
  resolveQuotedRootMessage,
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
}

export const EMPTY_MESSAGE_FEED: ProjectMessageFeedState = {
  messages: [],
  hasMore: false,
  loading: false,
  loadingEarlier: false,
  loaded: false,
  error: null,
}

const EMPTY_SUBSCRIPTIONS: ProjectSubscriptionsState = {
  items: [],
  loading: false,
  loaded: false,
  error: null,
}

const INITIAL_STATE: ProjectMessagesStoreState = {
  feedsByKey: {},
  subscriptionsByKey: {},
  turnStatusByKey: {},
}

let state: ProjectMessagesStoreState = INITIAL_STATE
const listeners = new Set<() => void>()
const inflightFeeds = new Map<string, Promise<ProjectMessage[]>>()
const inflightSubscriptions = new Map<
  string,
  Promise<ProjectSubscriptionSummary[]>
>()
const lastPresenceByKey = new Map<ProjectKey, string>()
const trackedProjectDraftKeys = new Set<string>()

const PROJECT_MSG_DRAFT_PREFIX = 'project-msg:'

export function projectMessageComposerDraftKey(draftKey: string): string {
  return `${PROJECT_MSG_DRAFT_PREFIX}${draftKey}`
}

function discardTrackedDraftsWithPrefix(prefix: string): void {
  for (const key of [...trackedProjectDraftKeys]) {
    if (key.startsWith(prefix)) {
      trackedProjectDraftKeys.delete(key)
      discardComposerDraft(projectMessageComposerDraftKey(key))
    }
  }
}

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
  discardTrackedDraftsWithPrefix(prefix)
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
    }
  })
}

export function clearProjectMessagesForHost(hostId: string): void {
  const hostPrefix = `@${hostId}/`
  discardTrackedDraftsWithPrefix(hostPrefix)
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
      if (!(key in prev.turnStatusByKey)) return prev
      const nextTurnStatus = { ...prev.turnStatusByKey }
      delete nextTurnStatus[key]
      return { ...prev, turnStatusByKey: nextTurnStatus }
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

export async function sendProjectMessageV3(
  projectKey: ProjectKey,
  target: 'channel' | string,
  content: string,
  opts?: {
    quoteMessageId?: string
    attachedOutputs?: ProjectAttachedOutput[]
    attachments?: HerdrQueueAttachmentInput[]
  },
): Promise<ProjectMessage> {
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
  })
  const stored = res.message
  applyProjectMessageEvent({
    type: 'project_message_appended',
    projectSlug,
    target,
    message: stored,
    ...(hostId ? { hostId } : {}),
  })
  return stored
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

export function getProjectMessageDraft(draftKey: string): string {
  if (!draftKey) return ''
  return composerDraft(projectMessageComposerDraftKey(draftKey)).text
}

export function setProjectMessageDraft(draftKey: string, text: string): void {
  if (!draftKey) return
  if (text) trackedProjectDraftKeys.add(draftKey)
  composerDraft(projectMessageComposerDraftKey(draftKey)).write(text)
}

export function trackProjectMessageDraftKey(draftKey: string): void {
  if (draftKey) trackedProjectDraftKeys.add(draftKey)
}

/**
 * Registers or clears a Main Messages-mode composer draft terminal inside
 * `composer-drafts.ts` so `useHerdrDraftPresenceSync` remains the single
 * authoritative writer to `HerdrClientPresence.setDraftTerminals`.
 */
export function setProjectMainMessagesDraft(
  projectKey: ProjectKey,
  mainTerminalAddress: string | null | undefined,
  hasDraft: boolean,
): void {
  const addr = hasDraft ? mainTerminalAddress?.trim() || null : null
  setEphemeralHerdrDraftAddress(`project-main:${projectKey}`, addr)
}

export function resetProjectMessagesStoreForTest(): void {
  clearEphemeralHerdrDraftAddresses()
  for (const key of [...trackedProjectDraftKeys]) {
    discardComposerDraft(projectMessageComposerDraftKey(key))
  }
  trackedProjectDraftKeys.clear()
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

/** Shared hydration + state hook for Thread Message Log in Drilldown and Fullscreen. */
export function useProjectThreadMessages(
  projectKey: ProjectKey,
  thread: Pick<ProjectThreadRef, 'id' | 'rootMessageId'> | null,
  active = true,
) {
  const threadId = thread?.id ?? ''
  const threadFeedKey = projectMessageFeedKey(projectKey, threadId)
  const channelFeedKey = projectMessageFeedKey(projectKey, 'channel')

  const slice = useProjectMessagesSelector((snap) => ({
    threadFeed: threadId
      ? (snap.feedsByKey[threadFeedKey] ?? EMPTY_MESSAGE_FEED)
      : EMPTY_MESSAGE_FEED,
    turnStatus: threadId ? (snap.turnStatusByKey[threadFeedKey] ?? null) : null,
    channelMessages:
      snap.feedsByKey[channelFeedKey]?.messages ?? EMPTY_MESSAGE_FEED.messages,
    subscriptions: snap.subscriptionsByKey[projectKey] ?? EMPTY_SUBSCRIPTIONS,
  }))

  useEffect(() => {
    if (!active || !threadId) return
    void loadProjectMessages(projectKey, threadId)
    if (!slice.subscriptions.loaded && !slice.subscriptions.loading) {
      void loadProjectSubscriptions(projectKey)
    }
  }, [
    active,
    projectKey,
    threadId,
    slice.subscriptions.loaded,
    slice.subscriptions.loading,
  ])

  const threadSubscriptions = useMemo(
    () =>
      threadId
        ? slice.subscriptions.items.filter((sub) => sub.threadId === threadId)
        : [],
    [slice.subscriptions.items, threadId],
  )

  const quotedRoot = useMemo(
    () =>
      thread
        ? resolveQuotedRootMessage(
            thread,
            slice.threadFeed.messages,
            slice.channelMessages,
            slice.threadFeed.hasMore,
          )
        : null,
    [
      thread,
      slice.threadFeed.messages,
      slice.threadFeed.hasMore,
      slice.channelMessages,
    ],
  )

  const loadEarlier = useCallback(() => {
    const first = slice.threadFeed.messages[0]
    if (!threadId || !first || slice.threadFeed.loadingEarlier) return
    void loadProjectMessages(projectKey, threadId, {
      beforeMessageId: first.id,
    })
  }, [
    threadId,
    slice.threadFeed.messages,
    slice.threadFeed.loadingEarlier,
    projectKey,
  ])

  const sendMessage = useCallback(
    async (text: string, attachments?: HerdrQueueAttachmentInput[]) => {
      if (!threadId) return
      await sendProjectMessageV3(
        projectKey,
        threadId,
        text,
        attachments && attachments.length > 0 ? { attachments } : undefined,
      )
    },
    [projectKey, threadId],
  )

  return {
    feed: slice.threadFeed,
    turnStatus: slice.turnStatus,
    subscriptions: threadSubscriptions,
    quotedRoot,
    loadEarlier,
    sendMessage,
  }
}
