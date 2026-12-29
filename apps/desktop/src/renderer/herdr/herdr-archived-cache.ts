/**
 * Shared renderer cache for the merged Past & Archived chats list returned by
 * `herdr.listArchivedChats()`. Keeps `HerdrSnapshot.archivedChats` lightweight
 * (manual archives only) while giving `PastArchivedDialog`, `Cmd+K`,
 * `HerdrArchivedPreview`, `app.tsx`, and Back/Forward history a single coherent
 * view with optimistic removal + rollback and cold-navigation lookup.
 */

import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'
import type {
  HerdrArchivedChat,
  HerdrSnapshot,
  HerdrTerminal,
} from '../../shared/herdr.ts'
import { errorMessage } from '../errors.ts'
import type { View } from '../frame/view-history.ts'
import { getHerdrBridge, getHerdrSnapshot } from './herdr-store.ts'

export type HerdrArchivedCacheState = {
  items: readonly HerdrArchivedChat[]
  loaded: boolean
  loading: boolean
  error: string | null
  fetchedAtMs: number | null
}

type Listener = () => void

const EMPTY_ITEMS: readonly HerdrArchivedChat[] = []

let rawItems: HerdrArchivedChat[] = []
let pendingRemovedIds = new Set<string>()
let pendingRemovedSnapshots = new Map<string, HerdrArchivedChat>()
let committedRemovedAtSeq = new Map<string, number>()
let mutationSeq = 0
let inFlight: Promise<readonly HerdrArchivedChat[]> | null = null
let queuedForcePromise: Promise<readonly HerdrArchivedChat[]> | null = null
const listeners = new Set<Listener>()

let state: HerdrArchivedCacheState = {
  items: EMPTY_ITEMS,
  loaded: false,
  loading: false,
  error: null,
  fetchedAtMs: null,
}

function emit(): void {
  for (const listener of listeners) listener()
}

function computeVisibleItems(): readonly HerdrArchivedChat[] {
  if (rawItems.length === 0) return EMPTY_ITEMS
  if (pendingRemovedIds.size === 0) return rawItems
  return rawItems.filter((item) => !pendingRemovedIds.has(item.id))
}

function updateState(patch: Partial<HerdrArchivedCacheState>): void {
  state = { ...state, ...patch }
  emit()
}

export function getArchivedChatsCacheSnapshot(): HerdrArchivedCacheState {
  return state
}

function subscribeArchivedChatsCache(listener: Listener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function useArchivedChatsCache(): HerdrArchivedCacheState {
  return useSyncExternalStore(
    subscribeArchivedChatsCache,
    getArchivedChatsCacheSnapshot,
    getArchivedChatsCacheSnapshot,
  )
}

/**
 * Fetches the latest merged Past & Archived list from `herdr.listArchivedChats()`,
 * coalescing concurrent requests and preserving cached items on refresh errors.
 */
export function refreshArchivedChats(options?: {
  force?: boolean
}): Promise<readonly HerdrArchivedChat[]> {
  const force = options?.force === true
  if (inFlight) {
    if (!force) return inFlight
    if (!queuedForcePromise) {
      queuedForcePromise = inFlight.then(() => {
        queuedForcePromise = null
        return refreshArchivedChats({ force: false })
      })
    }
    return queuedForcePromise
  }

  const bridge = getHerdrBridge()
  if (!bridge?.listArchivedChats) {
    const fallback = getHerdrSnapshot().archivedChats ?? []
    rawItems = fallback.filter((item) => !committedRemovedAtSeq.has(item.id))
    updateState({
      items: computeVisibleItems(),
      loaded: true,
      loading: false,
      error: null,
      fetchedAtMs: Date.now(),
    })
    return Promise.resolve(state.items)
  }

  const startSeq = mutationSeq
  updateState({ loading: true, error: null })

  const run = bridge
    .listArchivedChats()
    .then(
      (fetched) => {
        const nextRaw = fetched.filter((item) => {
          const committedSeq = committedRemovedAtSeq.get(item.id)
          return committedSeq === undefined || committedSeq <= startSeq
        })
        rawItems = nextRaw
        updateState({
          items: computeVisibleItems(),
          loaded: true,
          loading: false,
          error: null,
          fetchedAtMs: Date.now(),
        })
        return state.items
      },
      (cause) => {
        updateState({
          loading: false,
          error: errorMessage(cause),
        })
        return state.items
      },
    )
    .finally(() => {
      inFlight = null
      committedRemovedAtSeq.clear()
    })

  inFlight = run
  return run
}

/**
 * Optimistically removes an item from list views while `Hide`/`Forget` or
 * `Cmd+K` `Reopen` is in flight, keeping it resolvable for the active preview
 * until `commit()` completes (or restoring it to lists on `rollback()`).
 */
export function optimisticallyRemoveArchivedChat(archiveId: string): {
  commit: () => void
  rollback: () => void
} {
  let settled = false
  mutationSeq += 1
  const snapshotCopy =
    rawItems.find((item) => item.id === archiveId) ??
    getHerdrSnapshot().archivedChats?.find((item) => item.id === archiveId)
  if (snapshotCopy) pendingRemovedSnapshots.set(archiveId, snapshotCopy)
  pendingRemovedIds.add(archiveId)
  updateState({ items: computeVisibleItems() })

  return {
    commit() {
      if (settled) return
      settled = true
      commitArchivedChatRemoved(archiveId)
    },
    rollback() {
      if (settled) return
      settled = true
      pendingRemovedIds.delete(archiveId)
      pendingRemovedSnapshots.delete(archiveId)
      updateState({ items: computeVisibleItems() })
    },
  }
}

/**
 * Commits removal of an archived/past item after an RPC succeeds (used when
 * the caller keeps the row visible with a loading spinner while in flight).
 */
export function commitArchivedChatRemoved(archiveId: string): void {
  mutationSeq += 1
  committedRemovedAtSeq.set(archiveId, mutationSeq)
  pendingRemovedIds.delete(archiveId)
  pendingRemovedSnapshots.delete(archiveId)
  rawItems = rawItems.filter((item) => item.id !== archiveId)
  updateState({ items: computeVisibleItems() })
}

function findArchivedChatIn(
  archiveId: string,
  snapshot: HerdrSnapshot | undefined,
  cachedItems: readonly HerdrArchivedChat[],
): HerdrArchivedChat | undefined {
  if (!archiveId) return undefined
  const live = (snapshot ?? getHerdrSnapshot()).archivedChats?.find(
    (chat) => chat.id === archiveId,
  )
  if (live) return live
  const visible = cachedItems.find((chat) => chat.id === archiveId)
  if (visible) return visible
  // Keep in-flight pending removals resolvable for the active preview until commit().
  if (pendingRemovedIds.has(archiveId)) {
    return (
      rawItems.find((chat) => chat.id === archiveId) ??
      pendingRemovedSnapshots.get(archiveId)
    )
  }
  return undefined
}

/**
 * Synchronously resolves an archived or discovered `past:` chat from either the
 * live `HerdrSnapshot.archivedChats` overlay or the shared merged renderer cache.
 */
export function findCachedArchivedChat(
  archiveId: string,
  snapshot?: HerdrSnapshot,
): HerdrArchivedChat | undefined {
  return findArchivedChatIn(archiveId, snapshot, state.items)
}

/**
 * Pure cold-start resolution predicate for `archived-agent` views: holds while
 * `HerdrStore` is initializing or `HerdrClient` is completing its initial Unix
 * socket handshake (`connection === 'disconnected' && !error`), while letting
 * genuine offline/unavailable/errored states attempt one lookup and settle.
 */
export function evaluateArchivedChatResolution(args: {
  archiveId: string | null
  herdrReady: boolean
  herdrSnapshot: HerdrSnapshot | undefined
  chat: HerdrArchivedChat | undefined
  attemptedArchiveId: string | null
}): {
  needsColdLookup: boolean
  resolving: boolean
} {
  const { archiveId, herdrReady, herdrSnapshot, chat, attemptedArchiveId } =
    args
  if (!archiveId || chat) {
    return { needsColdLookup: false, resolving: false }
  }
  const herdrConnecting = Boolean(
    herdrSnapshot?.connection === 'disconnected' && !herdrSnapshot.error,
  )
  const needsColdLookup = Boolean(
    herdrReady && !herdrConnecting && attemptedArchiveId !== archiveId,
  )
  const resolving = Boolean(!herdrReady || herdrConnecting || needsColdLookup)
  return { needsColdLookup, resolving }
}

/**
 * Resolves `archived-agent` route targets across live manual archives and the
 * cached merged list, holding while Herdr connects and attempting one async
 * `listArchivedChats()` lookup on cold navigation before letting `App` fall
 * back to `home`.
 */
function useResolvedArchivedChat(
  archiveId: string | null,
  herdrReady: boolean,
  herdrSnapshot: HerdrSnapshot | undefined,
): {
  chat: HerdrArchivedChat | undefined
  resolving: boolean
} {
  const cache = useArchivedChatsCache()
  const [attemptedArchiveId, setAttemptedArchiveId] = useState<string | null>(
    null,
  )

  useEffect(() => {
    if (!archiveId) setAttemptedArchiveId(null)
  }, [archiveId])

  const chat = archiveId
    ? findArchivedChatIn(archiveId, herdrSnapshot, cache.items)
    : undefined
  const { needsColdLookup, resolving } = evaluateArchivedChatResolution({
    archiveId,
    herdrReady,
    herdrSnapshot,
    chat,
    attemptedArchiveId,
  })

  useEffect(() => {
    if (!archiveId || !needsColdLookup) return
    let cancelled = false
    void refreshArchivedChats({ force: true }).finally(() => {
      if (!cancelled) setAttemptedArchiveId(archiveId)
    })
    return () => {
      cancelled = true
    }
  }, [archiveId, needsColdLookup])

  return { chat, resolving }
}

/** Merges cached `listArchivedChats()` items with live `HerdrSnapshot.archivedChats` fallback. */
export function selectMergedArchivedChats(
  cache: HerdrArchivedCacheState,
  snapshot?: HerdrSnapshot,
): readonly HerdrArchivedChat[] {
  if (cache.loaded) return cache.items
  const manual = snapshot?.archivedChats ?? EMPTY_ITEMS
  if (pendingRemovedIds.size === 0) return manual
  return manual.filter((item) => !pendingRemovedIds.has(item.id))
}

async function reopenArchivedChatForPalette(
  archiveId: string,
  openArchivedChat: (archiveId: string) => void,
  openResumedAgent?: (terminal: HerdrTerminal, reused: boolean) => void,
  isCurrent: () => boolean = () => true,
): Promise<void> {
  const bridge = getHerdrBridge()
  if (!bridge?.reopenArchivedChat) {
    if (isCurrent()) openArchivedChat(archiveId)
    return
  }
  const optimistic = optimisticallyRemoveArchivedChat(archiveId)
  try {
    const result = await bridge.reopenArchivedChat(archiveId)
    if (result.resumed) {
      optimistic.commit()
      if (isCurrent() && openResumedAgent) {
        openResumedAgent(result.terminal, result.reused)
      }
      return
    }
    optimistic.rollback()
    if (isCurrent()) openArchivedChat(archiveId)
  } catch {
    optimistic.rollback()
    if (isCurrent()) openArchivedChat(archiveId)
  }
}

/**
 * App-level Past & Archived controller extracted from `app.tsx` so `app.tsx`
 * stays under the 550L guardrail while keeping dialog state, lazy `⌘K` refresh,
 * and cold-navigation resolution in one place.
 */
export function useAppArchivedChats({
  view,
  paletteOpen,
  herdrReady,
  herdrSnapshot,
  navigate,
  getNavGen,
  openResumedAgent,
}: {
  view: View
  paletteOpen: boolean
  herdrReady: boolean
  herdrSnapshot: HerdrSnapshot | undefined
  navigate: (next: View) => void
  getNavGen: () => number
  openResumedAgent: (terminal: HerdrTerminal, reused: boolean) => void
}) {
  const [pastArchivedOpen, setPastArchivedOpen] = useState(false)
  const cache = useArchivedChatsCache()
  const { chat: activeArchivedChat, resolving: resolvingArchivedChat } =
    useResolvedArchivedChat(
      view.name === 'archived-agent' ? view.archiveId : null,
      herdrReady,
      herdrSnapshot,
    )

  useEffect(() => {
    if (!paletteOpen || herdrSnapshot?.connection === 'disabled') return
    void refreshArchivedChats({ force: true })
  }, [paletteOpen, herdrSnapshot?.connection])

  const openArchivedChat = useCallback(
    (archiveId: string) => navigate({ name: 'archived-agent', archiveId }),
    [navigate],
  )
  const openPastArchived = useCallback(() => setPastArchivedOpen(true), [])
  const onForgottenArchivedChat = useCallback(
    (archiveId: string) => {
      if (view.name === 'archived-agent' && view.archiveId === archiveId) {
        navigate({ name: 'home' })
      }
    },
    [view, navigate],
  )

  return {
    pastArchivedOpen,
    openPastArchived,
    activeArchivedChat,
    resolvingArchivedChat,
    paletteProps: {
      archivedChats: selectMergedArchivedChats(cache, herdrSnapshot),
      openPastArchived,
      openArchivedChat,
      reopenArchivedChat: (archiveId: string) => {
        const gen = getNavGen()
        void reopenArchivedChatForPalette(
          archiveId,
          openArchivedChat,
          openResumedAgent,
          () => getNavGen() === gen,
        )
      },
    },
    dialogsProps: {
      open: pastArchivedOpen,
      onOpenChange: setPastArchivedOpen,
      onOpenArchivedChat: openArchivedChat,
      onForgottenArchivedChat,
    },
  }
}

export function resetArchivedChatsCacheForTest(): void {
  rawItems = []
  pendingRemovedIds = new Set()
  pendingRemovedSnapshots = new Map()
  committedRemovedAtSeq = new Map()
  mutationSeq = 0
  inFlight = null
  queuedForcePromise = null
  state = {
    items: EMPTY_ITEMS,
    loaded: false,
    loading: false,
    error: null,
    fetchedAtMs: null,
  }
  listeners.clear()
}
