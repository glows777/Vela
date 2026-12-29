/**
 * Client store & RPC actions for Vela Projects v3 pure `Channel / Thread
 * Message Log`, active PR/URL subscriptions, presence view reporting, and
 * Main Messages-mode draft sync with `HerdrClientPresence` (`setDraftTerminals`).
 *
 * Leaf module (zero import of `projects-store.ts`) to maintain a strict DAG.
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from 'react'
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
import {
  listHerdrDraftAddresses,
  subscribeComposerDraftPresence,
} from '../components/composer-drafts.ts'
import { shallowEqual } from '../desktop-store.ts'
import { errorMessage } from '../errors.ts'
import { getHerdrBridge } from '../herdr/herdr-store.ts'

export type ProjectMessageFeedState = {
  messages: ProjectMessage[]
  hasMore: boolean
  loading: boolean
  loadingEarlier: boolean
  loaded: boolean
  error: string | null
}

type ProjectSubscriptionsState = {
  items: ProjectSubscriptionSummary[]
  loading: boolean
  loaded: boolean
  error: string | null
}

export type ProjectMessagesStoreState = {
  feedsByKey: Record<string, ProjectMessageFeedState>
  subscriptionsBySlug: Record<string, ProjectSubscriptionsState>
}

export type QuotedRootSnapshot = NonNullable<ProjectMessage['quotedMessage']>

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
  subscriptionsBySlug: {},
}

let state: ProjectMessagesStoreState = INITIAL_STATE
const listeners = new Set<() => void>()
const inflightFeeds = new Map<string, Promise<ProjectMessage[]>>()
const inflightSubscriptions = new Map<
  string,
  Promise<ProjectSubscriptionSummary[]>
>()
const mainDraftAddressBySlug = new Map<string, string>()
const lastPresenceBySlug = new Map<string, string>()
let unsubscribeHerdrDrafts: (() => void) | null = null
let lastSyncedDraftKey: string | null = null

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
  projectSlug: string,
  target: string,
): string {
  return `${projectSlug}:${target}`
}

/**
 * Deduplicates messages by `id` (incoming wins) and keeps chronological order
 * by `timestamp` ascending with deterministic `id` tie-breaking.
 */
export function mergeProjectMessages(
  existing: readonly ProjectMessage[],
  incoming: readonly ProjectMessage[],
): ProjectMessage[] {
  if (incoming.length === 0) return existing.slice()
  const byId = new Map<string, ProjectMessage>()
  for (const msg of existing) byId.set(msg.id, msg)
  for (const msg of incoming) byId.set(msg.id, msg)
  return [...byId.values()].sort(
    (a, b) => a.timestamp - b.timestamp || a.id.localeCompare(b.id),
  )
}

/**
 * Merges a fetched `listMessages` page into cached feed state without creating
 * unreachable offline reconnect gaps or resurrecting a dead `Load earlier`
 * button after full history was already loaded.
 */
export function mergeProjectMessagePage(
  cur: ProjectMessageFeedState,
  fetched: readonly ProjectMessage[],
  opts: { isPagination: boolean; hasMore: boolean },
): { messages: ProjectMessage[]; hasMore: boolean } {
  if (opts.isPagination) {
    return {
      messages: mergeProjectMessages(cur.messages, fetched),
      hasMore: opts.hasMore,
    }
  }
  if (fetched.length === 0) {
    return {
      messages: cur.messages.slice(),
      hasMore: opts.hasMore,
    }
  }
  if (!opts.hasMore || cur.messages.length === 0) {
    const preservedDone = cur.loaded && !cur.hasMore
    return {
      messages: mergeProjectMessages(cur.messages, fetched),
      hasMore: preservedDone ? false : opts.hasMore,
    }
  }
  const sortedFetched = mergeProjectMessages([], fetched)
  const oldestFetched = sortedFetched[0]!
  const curHasOldest = cur.messages.some((m) => m.id === oldestFetched.id)
  const hasOlderCached = cur.messages.some(
    (m) =>
      m.timestamp < oldestFetched.timestamp ||
      (m.timestamp === oldestFetched.timestamp && m.id < oldestFetched.id),
  )
  if (!hasOlderCached || curHasOldest) {
    const preservedDone = cur.loaded && !cur.hasMore && curHasOldest
    return {
      messages: mergeProjectMessages(cur.messages, sortedFetched),
      hasMore: !preservedDone,
    }
  }
  // Older cached prefix does not reach `oldestFetched` while `hasMore === true`
  // (even if a live event overlapped the fetched tail): drop the disconnected
  // older prefix so `Load earlier` can bridge the gap cleanly.
  const liveFromWindow = cur.messages.filter(
    (m) =>
      m.timestamp > oldestFetched.timestamp ||
      (m.timestamp === oldestFetched.timestamp && m.id >= oldestFetched.id),
  )
  return {
    messages: mergeProjectMessages(liveFromWindow, sortedFetched),
    hasMore: true,
  }
}

/**
 * Resolves the verbatim Quoted Root Message for a Thread:
 * - When `thread.rootMessageId` is set, matches ONLY that exact id (embedded
 *   snapshot on a thread message first, then channel message lookup).
 * - Only when `rootMessageId` is absent AND `!hasMore` does it inspect the
 *   leading message (`threadMessages[0]`) as a fallback root quote.
 */
export function resolveQuotedRootMessage(
  thread: Pick<ProjectThreadRef, 'id' | 'rootMessageId'>,
  threadMessages: readonly ProjectMessage[],
  channelMessages: readonly ProjectMessage[],
  hasMore = false,
): QuotedRootSnapshot | null {
  const rootId = thread.rootMessageId?.trim()
  if (rootId) {
    for (const msg of threadMessages) {
      if (msg.quotedMessage?.id === rootId) return msg.quotedMessage
    }
    const root = channelMessages.find((m) => m.id === rootId)
    if (!root) return null
    return {
      id: root.id,
      authorKind: root.author.kind,
      content: root.content,
      timestamp: root.timestamp,
    }
  }
  if (hasMore || threadMessages.length === 0) return null
  const first = threadMessages[0]!
  if (first.quotedMessage) return first.quotedMessage
  if (!first.quotedMessageId) return null
  const hit = channelMessages.find((c) => c.id === first.quotedMessageId)
  if (!hit) return null
  return {
    id: hit.id,
    authorKind: hit.author.kind,
    content: hit.content,
    timestamp: hit.timestamp,
  }
}

export function applyProjectMessageEvent(event: ProjectsBridgeEvent): void {
  if (event.type === 'project_message_appended') {
    const key = projectMessageFeedKey(event.projectSlug, event.target)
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
    updateState((prev) => ({
      ...prev,
      subscriptionsBySlug: {
        ...prev.subscriptionsBySlug,
        [event.projectSlug]: {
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
    lastPresenceBySlug.delete(event.slug)
    if (mainDraftAddressBySlug.delete(event.slug)) {
      syncMergedDraftTerminals(true)
    }
    const prefix = `${event.slug}:`
    updateState((prev) => {
      let changed = false
      const nextFeeds: Record<string, ProjectMessageFeedState> = {}
      for (const [k, v] of Object.entries(prev.feedsByKey)) {
        if (k.startsWith(prefix)) changed = true
        else nextFeeds[k] = v
      }
      const nextSubs = { ...prev.subscriptionsBySlug }
      if (event.slug in nextSubs) {
        delete nextSubs[event.slug]
        changed = true
      }
      if (!changed) return prev
      return { feedsByKey: nextFeeds, subscriptionsBySlug: nextSubs }
    })
  }
}

export async function loadProjectMessages(
  projectSlug: string,
  target = 'channel',
  opts?: {
    limit?: number
    beforeMessageId?: string
    aroundMessageId?: string
  },
): Promise<ProjectMessage[]> {
  if (!projectSlug || !target) return []
  const key = projectMessageFeedKey(projectSlug, target)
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
  projectSlug: string,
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
  const res = await bridge.sendMessage({
    projectSlug,
    target,
    content,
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
  })
  return stored
}

export async function loadProjectSubscriptions(
  projectSlug: string,
  threadId?: string,
): Promise<ProjectSubscriptionSummary[]> {
  if (!projectSlug) return []
  const bridge = getBridge()
  if (!bridge || typeof bridge.listSubscriptions !== 'function') {
    updateState((prev) => {
      const cur = prev.subscriptionsBySlug[projectSlug] ?? EMPTY_SUBSCRIPTIONS
      if (cur.loaded && !cur.loading) return prev
      return {
        ...prev,
        subscriptionsBySlug: {
          ...prev.subscriptionsBySlug,
          [projectSlug]: { ...cur, loading: false, loaded: true },
        },
      }
    })
    return state.subscriptionsBySlug[projectSlug]?.items ?? []
  }

  const reqKey = `${projectSlug}:${threadId ?? '*'}`
  const existing = inflightSubscriptions.get(reqKey)
  if (existing) return existing

  updateState((prev) => {
    const cur = prev.subscriptionsBySlug[projectSlug] ?? EMPTY_SUBSCRIPTIONS
    return {
      ...prev,
      subscriptionsBySlug: {
        ...prev.subscriptionsBySlug,
        [projectSlug]: { ...cur, loading: true, error: null },
      },
    }
  })

  const task = (async (): Promise<ProjectSubscriptionSummary[]> => {
    try {
      const res = await bridge.listSubscriptions({
        projectSlug,
        ...(threadId ? { threadId } : {}),
      })
      const incoming = Array.isArray(res?.subscriptions)
        ? res.subscriptions
        : []
      updateState((prev) => {
        const cur = prev.subscriptionsBySlug[projectSlug] ?? EMPTY_SUBSCRIPTIONS
        const items = threadId
          ? [...cur.items.filter((s) => s.threadId !== threadId), ...incoming]
          : incoming
        return {
          ...prev,
          subscriptionsBySlug: {
            ...prev.subscriptionsBySlug,
            [projectSlug]: {
              items,
              loading: false,
              loaded: true,
              error: null,
            },
          },
        }
      })
      return state.subscriptionsBySlug[projectSlug]?.items ?? incoming
    } catch (cause) {
      const msg = errorMessage(cause)
      updateState((prev) => {
        const cur = prev.subscriptionsBySlug[projectSlug] ?? EMPTY_SUBSCRIPTIONS
        return {
          ...prev,
          subscriptionsBySlug: {
            ...prev.subscriptionsBySlug,
            [projectSlug]: {
              ...cur,
              loading: false,
              loaded: true,
              error: msg,
            },
          },
        }
      })
      return state.subscriptionsBySlug[projectSlug]?.items ?? []
    } finally {
      inflightSubscriptions.delete(reqKey)
    }
  })()

  inflightSubscriptions.set(reqKey, task)
  return task
}

export function reportProjectPresenceView(
  projectSlug: string,
  input: {
    view: ProjectPresenceView
    threadId?: string | null
    hasMainDraft?: boolean
  },
  opts?: { force?: boolean },
): void {
  if (!projectSlug) return
  const bridge = getBridge()
  if (!bridge || typeof bridge.setPresenceView !== 'function') return
  const key = `${input.view}|${input.threadId ?? ''}|${input.hasMainDraft ?? ''}`
  if (!opts?.force && lastPresenceBySlug.get(projectSlug) === key) return
  lastPresenceBySlug.set(projectSlug, key)
  void bridge
    .setPresenceView({
      projectSlug,
      view: input.view,
      ...(input.threadId !== undefined ? { threadId: input.threadId } : {}),
      ...(input.hasMainDraft !== undefined
        ? { hasMainDraft: input.hasMainDraft }
        : {}),
    })
    .catch(() => {})
}

function syncMergedDraftTerminals(force = false): void {
  const herdr = getHerdrBridge()
  if (!herdr?.setDraftTerminals) return
  if (!force && mainDraftAddressBySlug.size === 0) return
  const merged = Array.from(
    new Set([...listHerdrDraftAddresses(), ...mainDraftAddressBySlug.values()]),
  ).sort()
  const key = merged.join('\0')
  if (key === lastSyncedDraftKey) return
  lastSyncedDraftKey = key
  void herdr.setDraftTerminals(merged).catch(() => {})
}

/**
 * Mirrors Main Messages-mode composer draft state onto `HerdrClientPresence`
 * (`herdr.setDraftTerminals`) without clobbering standalone Herdr drafts, so
 * `Quiet Wake` accurately detects active typing in Main.
 */
export function setProjectMainMessagesDraft(
  projectSlug: string,
  mainTerminalAddress: string | null | undefined,
  hasDraft: boolean,
): void {
  const addr = mainTerminalAddress?.trim() || ''
  const prev = mainDraftAddressBySlug.get(projectSlug)
  if (hasDraft && addr) {
    if (prev === addr) return
    mainDraftAddressBySlug.set(projectSlug, addr)
    syncMergedDraftTerminals(true)
    return
  }
  if (prev === undefined) return
  mainDraftAddressBySlug.delete(projectSlug)
  syncMergedDraftTerminals(true)
}

export function startProjectMainDraftPresenceSync(): void {
  if (unsubscribeHerdrDrafts) return
  unsubscribeHerdrDrafts = subscribeComposerDraftPresence(() => {
    if (mainDraftAddressBySlug.size > 0) {
      syncMergedDraftTerminals(true)
    } else {
      lastSyncedDraftKey = null
    }
  })
}

export function resetProjectMessagesStoreForTest(): void {
  unsubscribeHerdrDrafts?.()
  unsubscribeHerdrDrafts = null
  mainDraftAddressBySlug.clear()
  lastPresenceBySlug.clear()
  lastSyncedDraftKey = null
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

export function useCachedExternalStore<S, T>(
  subscribeStore: (listener: () => void) => () => void,
  getStoreState: () => S,
  initialState: S,
  selector: (snap: S) => T,
  isEqual: (a: T, b: T) => boolean = shallowEqual,
): T {
  const cacheRef = useRef<{
    hasValue: boolean
    snap: S
    selector: (snap: S) => T
    isEqual: (a: T, b: T) => boolean
    value: T
  }>({
    hasValue: false,
    snap: initialState,
    selector,
    isEqual,
    value: undefined as T,
  })
  const getSnap = () => {
    const nextSnap = getStoreState()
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
  return useSyncExternalStore(subscribeStore, getSnap, getSnap)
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
  projectSlug: string,
  thread: Pick<ProjectThreadRef, 'id' | 'rootMessageId'> | null,
  active = true,
) {
  const threadId = thread?.id ?? ''
  const threadFeedKey = projectMessageFeedKey(projectSlug, threadId)
  const channelFeedKey = projectMessageFeedKey(projectSlug, 'channel')

  const slice = useProjectMessagesSelector((snap) => ({
    threadFeed: threadId
      ? (snap.feedsByKey[threadFeedKey] ?? EMPTY_MESSAGE_FEED)
      : EMPTY_MESSAGE_FEED,
    channelMessages:
      snap.feedsByKey[channelFeedKey]?.messages ?? EMPTY_MESSAGE_FEED.messages,
    subscriptions: snap.subscriptionsBySlug[projectSlug] ?? EMPTY_SUBSCRIPTIONS,
  }))

  useEffect(() => {
    if (!active || !threadId) return
    void loadProjectMessages(projectSlug, threadId)
    if (!slice.subscriptions.loaded && !slice.subscriptions.loading) {
      void loadProjectSubscriptions(projectSlug)
    }
  }, [
    active,
    projectSlug,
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
    void loadProjectMessages(projectSlug, threadId, {
      beforeMessageId: first.id,
    })
  }, [
    threadId,
    slice.threadFeed.messages,
    slice.threadFeed.loadingEarlier,
    projectSlug,
  ])

  const sendMessage = useCallback(
    async (text: string) => {
      if (!threadId) return
      await sendProjectMessageV3(projectSlug, threadId, text)
    },
    [projectSlug, threadId],
  )

  return {
    feed: slice.threadFeed,
    subscriptions: threadSubscriptions,
    quotedRoot,
    loadEarlier,
    sendMessage,
  }
}
