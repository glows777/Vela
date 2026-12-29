/**
 * Client store & RPC actions for Vela Projects v3 pure `Channel / Thread
 * Message Log`, active PR/URL subscriptions, presence view reporting, and
 * Main Messages-mode draft sync with `HerdrClientPresence` (`setDraftTerminals`).
 *
 * All maps and drafts are keyed by composite `ProjectKey` (`<slug>` local,
 * `@<hostId>/<slug>` remote) so same-slug projects across hosts never collide.
 */

import { useCallback, useEffect, useMemo } from 'react'
import type {
  ProjectAttachedOutput,
  ProjectMessage,
  ProjectPresenceView,
  ProjectSubscriptionSummary,
  ProjectThreadRef,
} from '../../shared/projects.ts'
import type {
  ProjectsBridge,
  ProjectsBridgeEvent,
} from '../../shared/projects-bridge.ts'
import { formatProjectKey, type ProjectKey } from '../../shared/remote-hosts.ts'
import {
  clearEphemeralHerdrDraftAddresses,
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
  draftsByKey: Record<string, string>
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
  draftsByKey: {},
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
  updateState((prev) => {
    let changed = false
    const nextFeeds: Record<string, ProjectMessageFeedState> = {}
    for (const [k, v] of Object.entries(prev.feedsByKey)) {
      if (k.startsWith(prefix)) changed = true
      else nextFeeds[k] = v
    }
    const nextDrafts: Record<string, string> = {}
    for (const [k, v] of Object.entries(prev.draftsByKey)) {
      if (k.startsWith(prefix)) changed = true
      else nextDrafts[k] = v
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
      draftsByKey: nextDrafts,
    }
  })
}

export function clearProjectMessagesForHost(hostId: string): void {
  const hostPrefix = `@${hostId}/`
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
    const nextDrafts: Record<string, string> = {}
    for (const [k, v] of Object.entries(prev.draftsByKey)) {
      if (k.startsWith(hostPrefix)) changed = true
      else nextDrafts[k] = v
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
      draftsByKey: nextDrafts,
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
  return state.draftsByKey[draftKey] ?? ''
}

/** Reactively subscribes to the shared per-stream draft text (`draftKey`). */
export function useProjectMessageDraft(draftKey: string | undefined): string {
  return useProjectMessagesSelector(
    (snap) => (draftKey ? (snap.draftsByKey[draftKey] ?? '') : ''),
    Object.is,
  )
}

export function setProjectMessageDraft(draftKey: string, text: string): void {
  if (!draftKey) return
  updateState((prev) => {
    const cur = prev.draftsByKey[draftKey] ?? ''
    if (cur === text) return prev
    const nextDrafts = { ...prev.draftsByKey }
    if (text) nextDrafts[draftKey] = text
    else delete nextDrafts[draftKey]
    return { ...prev, draftsByKey: nextDrafts }
  })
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
  lastPresenceByKey.clear()
  inflightFeeds.clear()
  inflightSubscriptions.clear()
  state = INITIAL_STATE
  listeners.clear()
}

export function getProjectMessagesSnapshot(): ProjectMessagesStoreState {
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
    async (text: string) => {
      if (!threadId) return
      await sendProjectMessageV3(projectKey, threadId, text)
    },
    [projectKey, threadId],
  )

  return {
    feed: slice.threadFeed,
    subscriptions: threadSubscriptions,
    quotedRoot,
    loadEarlier,
    sendMessage,
  }
}
