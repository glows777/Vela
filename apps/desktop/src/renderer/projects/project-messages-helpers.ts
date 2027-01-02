/**
 * Pure message feed merge, reconnect pagination, and quoted-root helpers for
 * Projects v3 `project-messages-store.ts`.
 */

import type { ProjectMessage, ProjectThreadRef } from '../../shared/projects.ts'
import type { ProjectKey } from '../../shared/remote-hosts.ts'
import {
  clearEphemeralHerdrDraftAddresses,
  composerDraft,
  discardComposerDraft,
  setEphemeralHerdrDraftAddress,
} from '../components/composer-drafts.ts'

import { splitProjectKey } from './project-key-helpers.ts'
import { omitKeysMatching } from './project-store-reducers.ts'

export function projectDecisionBusyKey(
  projectKey: ProjectKey,
  messageId: string,
): string {
  const { key } = splitProjectKey(projectKey)
  return `${key}::${messageId}`
}

export function pruneProjectMessagesStateEntries<
  T extends {
    feedsByKey: Record<string, unknown>
    pendingDecisionsByProjectKey: Record<string, unknown>
    submittingDecisionKeys: Record<string, true>
    subscriptionsByKey: Record<string, unknown>
    turnStatusByKey: Record<string, unknown>
    queueByKey: Record<string, unknown>
  },
>(prev: T, feedPrefix: string, subPredicate: (key: string) => boolean): T {
  const matchFeed = (k: string) => k.startsWith(feedPrefix)
  const feedsByKey = omitKeysMatching(prev.feedsByKey, matchFeed)
  const pendingDecisionsByProjectKey = omitKeysMatching(
    prev.pendingDecisionsByProjectKey,
    subPredicate,
  )
  const submittingDecisionKeys = omitKeysMatching(
    prev.submittingDecisionKeys,
    (k) => {
      const sep = k.indexOf('::')
      return sep > 0 && subPredicate(k.slice(0, sep))
    },
  )
  const turnStatusByKey = omitKeysMatching(prev.turnStatusByKey, matchFeed)
  const queueByKey = omitKeysMatching(prev.queueByKey, matchFeed)
  const subscriptionsByKey = omitKeysMatching(
    prev.subscriptionsByKey,
    subPredicate,
  )
  if (
    feedsByKey === prev.feedsByKey &&
    pendingDecisionsByProjectKey === prev.pendingDecisionsByProjectKey &&
    submittingDecisionKeys === prev.submittingDecisionKeys &&
    turnStatusByKey === prev.turnStatusByKey &&
    queueByKey === prev.queueByKey &&
    subscriptionsByKey === prev.subscriptionsByKey
  ) {
    return prev
  }
  return {
    ...prev,
    feedsByKey,
    pendingDecisionsByProjectKey,
    submittingDecisionKeys,
    subscriptionsByKey,
    turnStatusByKey,
    queueByKey,
  }
}

const PROJECT_MSG_DRAFT_PREFIX = 'project-msg:'
const trackedProjectDraftKeys = new Set<string>()

export function projectMessageComposerDraftKey(draftKey: string): string {
  return `${PROJECT_MSG_DRAFT_PREFIX}${draftKey}`
}

export function discardTrackedProjectDraftsWithPrefix(prefix: string): void {
  for (const key of [...trackedProjectDraftKeys]) {
    if (key.startsWith(prefix)) {
      trackedProjectDraftKeys.delete(key)
      discardComposerDraft(projectMessageComposerDraftKey(key))
    }
  }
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

export function resetTrackedProjectDraftsForTest(): void {
  clearEphemeralHerdrDraftAddresses()
  for (const key of [...trackedProjectDraftKeys]) {
    discardComposerDraft(projectMessageComposerDraftKey(key))
  }
  trackedProjectDraftKeys.clear()
}

export type ProjectMessageFeedState = {
  messages: ProjectMessage[]
  hasMore: boolean
  loading: boolean
  loadingEarlier: boolean
  loaded: boolean
  error: string | null
}

export type QuotedRootSnapshot = NonNullable<ProjectMessage['quotedMessage']>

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
