import type { Message } from '../shared/bridge.ts'
import { clientMessageIdsOf } from './session/stream-state.ts'
import {
  mergeSessionMessages,
  reconcileLocalMessages,
  type Snapshot,
  withoutKey,
} from './store-state.ts'

export const MESSAGE_CACHE_LIMIT = 12

function setEarlierFlag(
  earlier: Snapshot['earlier'],
  sessionId: string,
  hasEarlier: boolean,
): Snapshot['earlier'] {
  if (hasEarlier) {
    return earlier[sessionId] === true
      ? earlier
      : { ...earlier, [sessionId]: true }
  }
  return withoutKey(earlier, sessionId)
}

function clearLocalEarlier(
  earlier: Snapshot['earlier'],
  sessions: Snapshot['sessions'],
  ids: readonly string[],
): Snapshot['earlier'] {
  let next = earlier
  for (const sid of ids) {
    if (sessions[sid]?.channel !== 'lark') next = withoutKey(next, sid)
  }
  return next
}

/**
 * Prepends an older local page onto `existing` via `mergeSessionMessages`, keeping older rows
 * ahead of newer rows on identical timestamps while letting fresher older copies retire matches.
 */
export function prependLocalMessages(
  existing: Message[],
  older: Message[],
): Message[] {
  if (older.length === 0) return existing
  const olderIds = new Set(older.map((message) => message.id))
  const olderClientIds = new Set(older.flatMap(clientMessageIdsOf))
  const keptExisting = existing.filter(
    (message) =>
      !olderIds.has(message.id) &&
      !(
        message.id.startsWith('pending:') &&
        clientMessageIdsOf(message).some((id) => olderClientIds.has(id))
      ),
  )
  return mergeSessionMessages(older, keptExisting)
}

function buildMergeMessagesPatch(
  snapshot: Snapshot,
  sessionId: string,
  incoming: Message[],
  handedOver?: Snapshot['streams'],
): Partial<Snapshot> | undefined {
  const existingList = snapshot.messages[sessionId] ?? []
  if (incoming.length === 0) {
    if (snapshot.messages[sessionId] !== undefined) return undefined
    return { messages: { ...snapshot.messages, [sessionId]: [] } }
  }
  // One publish, so the committed message and the live turn it replaced land in the same render.
  return {
    ...(handedOver ? { streams: handedOver } : {}),
    messages: {
      ...snapshot.messages,
      [sessionId]: mergeSessionMessages(existingList, incoming),
    },
  }
}

function buildReplaceMessagesPatch(
  snapshot: Snapshot,
  sessionId: string,
  incoming: Message[],
  liveSinceReadStart?: ReadonlySet<string>,
  hasEarlier?: boolean,
): Partial<Snapshot> {
  return {
    messages: {
      ...snapshot.messages,
      [sessionId]: reconcileLocalMessages(
        snapshot.messages[sessionId] ?? [],
        incoming,
        liveSinceReadStart,
        snapshot.sessions[sessionId]?.engine?.driver,
      ),
    },
    ...(hasEarlier === undefined
      ? {}
      : { earlier: setEarlierFlag(snapshot.earlier, sessionId, hasEarlier) }),
  }
}

function buildPrependMessagesPatch(
  snapshot: Snapshot,
  sessionId: string,
  incoming: Message[],
  hasEarlier: boolean,
): Partial<Snapshot> {
  return {
    messages: {
      ...snapshot.messages,
      [sessionId]: prependLocalMessages(
        snapshot.messages[sessionId] ?? [],
        incoming,
      ),
    },
    earlier: setEarlierFlag(snapshot.earlier, sessionId, hasEarlier),
  }
}

export function createMessageCache(limit = MESSAGE_CACHE_LIMIT) {
  const order = new Set<string>()
  return {
    touch(sessionId: string) {
      order.delete(sessionId)
      order.add(sessionId)
    },
    prune(
      messages: Snapshot['messages'],
      earlier: Snapshot['earlier'],
      isProtected: (sessionId: string) => boolean,
      onEvict: (sessionId: string) => void,
    ): {
      messages: Snapshot['messages']
      earlier: Snapshot['earlier']
      evicted: string[]
    } {
      for (const sid of [...order]) {
        if (messages[sid] === undefined) order.delete(sid)
      }
      for (const sid of Object.keys(messages)) {
        if (!order.has(sid)) order.add(sid)
      }
      const evictable: string[] = []
      for (const sid of order) {
        if (!isProtected(sid)) evictable.push(sid)
      }
      const excess = evictable.length - limit
      if (excess <= 0) return { messages, earlier, evicted: [] }
      const nextMessages = { ...messages }
      let nextEarlier = earlier
      const evicted = evictable.slice(0, excess)
      for (const sid of evicted) {
        order.delete(sid)
        delete nextMessages[sid]
        nextEarlier = withoutKey(nextEarlier, sid)
        onEvict(sid)
      }
      return { messages: nextMessages, earlier: nextEarlier, evicted }
    },
  }
}

export function createSnapshotMessageCache(deps: {
  getSnapshot: () => Snapshot
  rawPublish: (change: Partial<Snapshot>, batch?: boolean) => void
  isVisible: (sessionId: string) => boolean
  hasInFlight: (sessionId: string) => boolean
  onEvict: (sessionId: string) => void
  limit?: number
}) {
  const cache = createMessageCache(deps.limit)
  let pruneQueued = false

  const isProtected = (
    sid: string,
    messages: Snapshot['messages'],
    streams: Snapshot['streams'],
  ): boolean =>
    Boolean(
      streams[sid] ||
        deps.isVisible(sid) ||
        deps.hasInFlight(sid) ||
        messages[sid]?.some((message) => message.id.startsWith('pending:')),
    )

  const pruneNow = () => {
    const current = deps.getSnapshot()
    const result = cache.prune(
      current.messages,
      current.earlier,
      (sid) => isProtected(sid, current.messages, current.streams),
      deps.onEvict,
    )
    if (result.evicted.length > 0) {
      deps.rawPublish({ messages: result.messages, earlier: result.earlier })
    }
  }

  const publish = (change: Partial<Snapshot>, batch = false) => {
    const current = deps.getSnapshot()
    const messagesChanged =
      change.messages !== undefined && change.messages !== current.messages
    const streamsShrank =
      change.streams !== undefined &&
      change.streams !== current.streams &&
      Object.keys(change.streams).length < Object.keys(current.streams).length
    if (!messagesChanged && !streamsShrank) {
      deps.rawPublish(change, batch)
      return
    }
    const nextMessages = change.messages ?? current.messages
    const nextEarlier = change.earlier ?? current.earlier
    const nextStreams = change.streams ?? current.streams
    if (messagesChanged) {
      for (const sid of Object.keys(nextMessages)) {
        if (nextMessages[sid] !== current.messages[sid]) cache.touch(sid)
      }
    }
    const result = cache.prune(
      nextMessages,
      nextEarlier,
      (sid) => isProtected(sid, nextMessages, nextStreams),
      deps.onEvict,
    )
    deps.rawPublish(
      result.evicted.length > 0
        ? { ...change, messages: result.messages, earlier: result.earlier }
        : change,
      batch,
    )
  }

  return {
    publish,
    merge(
      sessionId: string,
      incoming: Message[],
      handedOver?: Snapshot['streams'],
    ) {
      const patch = buildMergeMessagesPatch(
        deps.getSnapshot(),
        sessionId,
        incoming,
        handedOver,
      )
      if (patch) publish(patch)
    },
    replace(
      sessionId: string,
      incoming: Message[],
      liveSinceReadStart?: ReadonlySet<string>,
      hasEarlier?: boolean,
    ) {
      publish(
        buildReplaceMessagesPatch(
          deps.getSnapshot(),
          sessionId,
          incoming,
          liveSinceReadStart,
          hasEarlier,
        ),
      )
    },
    prepend(sessionId: string, incoming: Message[], hasEarlier: boolean) {
      publish(
        buildPrependMessagesPatch(
          deps.getSnapshot(),
          sessionId,
          incoming,
          hasEarlier,
        ),
      )
    },
    clearEarlierFor(ids: readonly string[]) {
      const current = deps.getSnapshot()
      const earlier = clearLocalEarlier(current.earlier, current.sessions, ids)
      if (earlier !== current.earlier) deps.rawPublish({ earlier })
    },
    activate(sessionId: string) {
      cache.touch(sessionId)
      pruneNow()
    },
    schedulePrune() {
      if (pruneQueued) return
      pruneQueued = true
      queueMicrotask(() => {
        pruneQueued = false
        pruneNow()
      })
    },
  }
}
