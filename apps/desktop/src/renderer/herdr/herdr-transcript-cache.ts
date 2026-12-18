/**
 * Bounded renderer-side LRU caches and structural message reconciliation for Herdr
 * transcripts and model-control states. Eliminates warm-switch blank/spinner flashes
 * and preserves `React.memo` object identity on unchanged historical `Message` rows
 * across streaming updates.
 */

import type { Message } from '../../shared/bridge.ts'
import type { HerdrTerminal, HerdrTranscriptState } from '../../shared/herdr.ts'
import type { HerdrModelState } from '../../shared/herdr-model.ts'
import type { DisplayMessage } from '../session/native-replies.ts'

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

function isEqualJson(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (
    a === null ||
    b === null ||
    typeof a !== 'object' ||
    typeof b !== 'object'
  ) {
    return false
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
      return false
    }
    for (let i = 0; i < a.length; i++) {
      if (!isEqualJson(a[i], b[i])) return false
    }
    return true
  }
  const aRec = a as Record<string, unknown>
  const bRec = b as Record<string, unknown>
  const aKeys = Object.keys(aRec)
  const bKeys = Object.keys(bRec)
  if (aKeys.length !== bKeys.length) return false
  for (const key of aKeys) {
    if (!Object.hasOwn(bRec, key) || !isEqualJson(aRec[key], bRec[key])) {
      return false
    }
  }
  return true
}

function isSameStringArray(
  a: readonly string[] | undefined,
  b: readonly string[] | undefined,
): boolean {
  if (a === b) return true
  if (!a || !b || a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function isSameMessage(a: DisplayMessage, b: DisplayMessage): boolean {
  if (a === b) return true
  if (
    a.id !== b.id ||
    a.role !== b.role ||
    a.text !== b.text ||
    a.sessionId !== b.sessionId ||
    a.createdAt !== b.createdAt ||
    a.runId !== b.runId ||
    a.senderName !== b.senderName ||
    a.postedByApp !== b.postedByApp ||
    a.clientMessageId !== b.clientMessageId ||
    a.thinking !== b.thinking ||
    a.durationMs !== b.durationMs ||
    a.sourceMessageId !== b.sourceMessageId ||
    a.sourceRunId !== b.sourceRunId
  ) {
    return false
  }
  if (!isSameStringArray(a.clientMessageIds, b.clientMessageIds)) return false
  if (!isSameStringArray(a.mergedMessageIds, b.mergedMessageIds)) return false
  if (!isEqualJson(a.nativePart, b.nativePart)) return false
  if (!isEqualJson(a.images, b.images)) return false
  if (!isEqualJson(a.blocks, b.blocks)) return false
  if (!isEqualJson(a.tools, b.tools)) return false
  return true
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
  const prevById = new Map<string, Message>()
  for (const msg of prev.messages) prevById.set(msg.id, msg)

  let identicalArray = prev.messages.length === next.messages.length
  let reusedAny = false
  const merged = next.messages.map((msg, idx) => {
    const existing = prevById.get(msg.id)
    if (existing && isSameMessage(existing, msg)) {
      reusedAny = true
      if (identicalArray && prev.messages[idx] !== existing) {
        identicalArray = false
      }
      return existing
    }
    identicalArray = false
    return msg
  })

  if (identicalArray) {
    return { ...next, messages: prev.messages }
  }
  return reusedAny ? { ...next, messages: merged } : next
}

/**
 * Preserves object identity on unchanged merged `DisplayMessage` turns across streaming
 * updates (for multi-step assistant spans rebuilt by `mergeHerdrAssistantTurns`).
 */
export function reconcileDisplayMessages(
  prev: readonly DisplayMessage[],
  next: DisplayMessage[],
): DisplayMessage[] {
  if (prev.length === 0 || next.length === 0) return next
  const prevById = new Map<string, DisplayMessage>()
  for (const msg of prev) prevById.set(msg.id, msg)

  let identicalArray = prev.length === next.length
  let reusedAny = false
  const merged = next.map((msg, idx) => {
    const existing = prevById.get(msg.id)
    if (existing && isSameMessage(existing, msg)) {
      reusedAny = true
      if (identicalArray && prev[idx] !== existing) {
        identicalArray = false
      }
      return existing
    }
    identicalArray = false
    return msg
  })

  if (identicalArray) return prev as DisplayMessage[]
  return reusedAny ? merged : next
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
