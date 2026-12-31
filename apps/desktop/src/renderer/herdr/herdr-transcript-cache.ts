/**
 * Bounded renderer-side LRU caches and structural message reconciliation for Herdr
 * transcripts and model-control states. Eliminates warm-switch blank/spinner flashes
 * and preserves `React.memo` object identity on unchanged historical `Message` rows
 * across streaming updates.
 */

import type { Message } from '../../shared/bridge.ts'
import type { HerdrTerminal, HerdrTranscriptState } from '../../shared/herdr.ts'
import type { HerdrModelState } from '../../shared/herdr-model.ts'
import {
  reconcileCanonicalTurnsById,
  reconcileMessagesById,
} from '../../shared/message-equal.ts'

const MAX_CACHE_ENTRIES = 32

type CacheEntry<T> = {
  identity: string
  value: T
}

const transcriptCache = new Map<
  string,
  CacheEntry<HerdrTranscriptState<Message>>
>()
const modelCache = new Map<string, CacheEntry<HerdrModelState>>()

/** Stable per-incarnation cache key so recreated terminals at a reused address invalidate automatically. */
export function herdrTerminalCacheIdentity(terminal: HerdrTerminal): string {
  return `${terminal.identity || ''}:${terminal.created_ms ?? 0}`
}

/**
 * Reuses object references for unchanged `Message` items from `prev` so streaming
 * transcript snapshots do not invalidate `React.memo(MessageView)` on historical turns.
 */
export function reconcileTranscriptState(
  prev: HerdrTranscriptState<Message> | null,
  next: HerdrTranscriptState<Message>,
): HerdrTranscriptState<Message> {
  if (
    !prev ||
    prev.terminal !== next.terminal ||
    prev.messages.length === 0 ||
    next.messages.length === 0
  ) {
    return next
  }
  const messages = reconcileMessagesById(prev.messages, next.messages)
  const canonicalTurns =
    prev.canonicalTurns && next.canonicalTurns
      ? reconcileCanonicalTurnsById(prev.canonicalTurns, next.canonicalTurns)
      : next.canonicalTurns
  if (messages === next.messages && canonicalTurns === next.canonicalTurns) {
    return next
  }
  return {
    ...next,
    messages,
    ...(canonicalTurns !== undefined ? { canonicalTurns } : {}),
  }
}

function readLru<T>(
  map: Map<string, CacheEntry<T>>,
  key: string,
  identity: string,
): T | null {
  const hit = map.get(key)
  if (!hit) return null
  if (hit.identity !== identity) {
    map.delete(key)
    return null
  }
  map.delete(key)
  map.set(key, hit)
  return hit.value
}

function writeLru<T>(
  map: Map<string, CacheEntry<T>>,
  key: string,
  identity: string,
  value: T,
): void {
  map.delete(key)
  map.set(key, { identity, value })
  while (map.size > MAX_CACHE_ENTRIES) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

export function readCachedHerdrTranscript(
  address: string,
  identity: string,
): HerdrTranscriptState<Message> | null {
  return readLru(transcriptCache, address, identity)
}

export function writeCachedHerdrTranscript(
  address: string,
  identity: string,
  state: HerdrTranscriptState<Message> | null,
): void {
  if (!state || state.binding.kind === 'unbound') {
    transcriptCache.delete(address)
    return
  }
  if (state.binding.kind !== 'file' && state.binding.kind !== 'vela-rpc') {
    return
  }
  writeLru(transcriptCache, address, identity, state)
}

export function readCachedHerdrModel(
  scopeKey: string,
  identity: string,
): HerdrModelState | null {
  return readLru(modelCache, scopeKey, identity)
}

export function writeCachedHerdrModel(
  scopeKey: string,
  identity: string,
  state: HerdrModelState | null,
): void {
  if (!state) {
    modelCache.delete(scopeKey)
    return
  }
  writeLru(modelCache, scopeKey, identity, state)
}

export function clearHerdrRendererCaches(): void {
  transcriptCache.clear()
  modelCache.clear()
}
