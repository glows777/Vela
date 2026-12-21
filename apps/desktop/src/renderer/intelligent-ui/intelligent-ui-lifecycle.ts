/**
 * Pure identity, bounded caching, and deferred-disposal lifecycle helpers shared
 * by `IntelligentUiBlock` and `IntelligentUiContext` without circular imports.
 */

import type {
  IntelligentUiBridge,
  VelaUiError,
  VelaUiRenderResult,
} from '../../shared/intelligent-ui/types.ts'
import type { CodeBlockScope } from '../components/code-block-state.ts'

const MAX_BOUNDED_ID_LEN = 160
const MAX_CACHE_ENTRIES = 64
const MAX_HANDOFF_SESSIONS = 64
const MAX_HANDOFF_PER_SESSION = 64
const MAX_ADOPTED_ENTRIES = 128
const DISPOSE_GRACE_MS = 50

type CachedEntry = {
  readonly scope: string
  readonly result: VelaUiRenderResult
}

const activeMounts = new Map<string, number>()
const pendingDisposes = new Map<string, ReturnType<typeof setTimeout>>()
const activeScopes = new Map<string, number>()
const pendingScopeDisposes = new Map<string, ReturnType<typeof setTimeout>>()
const cachedResults = new Map<string, CachedEntry>()
const liveHandoffBySession = new Map<
  string,
  { runId: string; entries: Map<string, string> }
>()
const adoptedByCommittedKey = new Map<string, string>()

function putBounded<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  map.delete(key)
  map.set(key, value)
  if (map.size <= max) return
  const oldest = map.keys().next().value
  if (oldest !== undefined) map.delete(oldest)
}

function fnv1aHex(input: string, seed: number): string {
  let hash = seed >>> 0
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}

/**
 * Ensures an Intelligent UI `instanceId` or `scope` is non-empty and stays
 * strictly beneath the main-process IPC 200-character validation ceiling.
 */
export function boundIntelligentUiId(raw: string): string {
  const trimmed = raw.trim() || 'iui'
  if (trimmed.length <= MAX_BOUNDED_ID_LEN) return trimmed
  const digest = fnv1aHex(trimmed, 0x811c9dc5) + fnv1aHex(trimmed, 0x9e3779b9)
  return `${trimmed.slice(0, MAX_BOUNDED_ID_LEN - 17)}#${digest}`
}

/** Resolves the logical sandbox pool scope for a rendered `vela-ui` block. */
export function resolveIntelligentUiScope(
  ctxScope: string | undefined,
  blockScope: CodeBlockScope | undefined,
): string {
  if (ctxScope?.trim()) return boundIntelligentUiId(ctxScope)
  if (blockScope?.sessionId) {
    return boundIntelligentUiId(`session:${blockScope.sessionId}`)
  }
  return 'default'
}

/**
 * Derives a stable `instanceId` scoped to `sessionId + messageId + blockKey + offset`
 * (or `runId` while streaming), seamlessly adopting the live sandbox instance across
 * `LiveStreamTurn -> MessageView` commits so user edits survive turn settlement.
 */
export function resolveIntelligentUiInstanceId(
  blockScope: CodeBlockScope | undefined,
  offset: number | undefined,
  fallbackScope: string,
  reactId: string,
): string {
  if (blockScope?.sessionId) {
    const slotKey = `${blockScope.blockKey}:${offset ?? 0}`
    if (blockScope.messageId) {
      const committedKey = `${blockScope.sessionId}\u0000m:${blockScope.messageId}\u0000${slotKey}`
      const alreadyAdopted = adoptedByCommittedKey.get(committedKey)
      if (alreadyAdopted) return alreadyAdopted

      const handoff = liveHandoffBySession.get(blockScope.sessionId)
      if (
        handoff &&
        (handoff.runId === 'live' || handoff.runId === blockScope.runId)
      ) {
        const liveId = handoff.entries.get(slotKey)
        if (liveId) {
          handoff.entries.delete(slotKey)
          if (handoff.entries.size === 0) {
            liveHandoffBySession.delete(blockScope.sessionId)
          }
          putBounded(
            adoptedByCommittedKey,
            committedKey,
            liveId,
            MAX_ADOPTED_ENTRIES,
          )
          return liveId
        }
      }

      return boundIntelligentUiId(
        `iui:${blockScope.sessionId}:m:${blockScope.messageId}:${slotKey}`,
      )
    }

    const runKey = blockScope.runId ?? 'live'
    const liveId = boundIntelligentUiId(
      `iui:${blockScope.sessionId}:r:${runKey}:${slotKey}`,
    )
    if (blockScope.live) {
      let handoff = liveHandoffBySession.get(blockScope.sessionId)
      if (!handoff || handoff.runId !== runKey) {
        handoff = { runId: runKey, entries: new Map() }
      }
      putBounded(handoff.entries, slotKey, liveId, MAX_HANDOFF_PER_SESSION)
      putBounded(
        liveHandoffBySession,
        blockScope.sessionId,
        handoff,
        MAX_HANDOFF_SESSIONS,
      )
    }
    return liveId
  }

  return boundIntelligentUiId(
    `iui:${fallbackScope}:u:${reactId}:${offset ?? 0}`,
  )
}

/** Reads the live preload `window.vela.intelligentUi` bridge if available. */
export function getIntelligentUiBridge(): IntelligentUiBridge | undefined {
  if (typeof window === 'undefined') return undefined
  return window.vela?.intelligentUi
}

/** Reads the live preload clipboard helper if available. */
export function getClipboardCopyFn():
  | ((text: string) => Promise<void>)
  | undefined {
  if (typeof window === 'undefined') return undefined
  const fn = window.vela?.copyMessageCode
  return typeof fn === 'function' ? (text) => fn(text) : undefined
}

export function readCachedIntelligentUiResult(
  instanceId: string,
): VelaUiRenderResult | undefined {
  return cachedResults.get(instanceId)?.result
}

export function writeCachedIntelligentUiResult(
  instanceId: string,
  scope: string,
  result: VelaUiRenderResult,
): void {
  putBounded(cachedResults, instanceId, { scope, result }, MAX_CACHE_ENTRIES)
}

export function deleteCachedIntelligentUiResult(instanceId: string): void {
  cachedResults.delete(instanceId)
}

/** Acquires a mount lease on `instanceId`, cancelling any pending deferred dispose. */
export function acquireIntelligentUiInstance(instanceId: string): void {
  const pending = pendingDisposes.get(instanceId)
  if (pending) {
    clearTimeout(pending)
    pendingDisposes.delete(instanceId)
  }
  activeMounts.set(instanceId, (activeMounts.get(instanceId) ?? 0) + 1)
}

/**
 * Releases a mount lease on `instanceId`. When no mounts remain, disposes the
 * sandbox instance after a brief grace window so same-commit remounts (StrictMode
 * or `LiveStreamTurn -> MessageView` handoff) preserve VM state without flicker.
 */
export function releaseIntelligentUiInstance(
  instanceId: string,
  onDispose: () => void,
): void {
  const next = (activeMounts.get(instanceId) ?? 1) - 1
  if (next > 0) {
    activeMounts.set(instanceId, next)
    return
  }
  activeMounts.delete(instanceId)
  const existing = pendingDisposes.get(instanceId)
  if (existing) clearTimeout(existing)
  const timer = setTimeout(() => {
    pendingDisposes.delete(instanceId)
    if ((activeMounts.get(instanceId) ?? 0) > 0) return
    cachedResults.delete(instanceId)
    onDispose()
  }, DISPOSE_GRACE_MS)
  pendingDisposes.set(instanceId, timer)
}

function clearCachedScope(scope: string): void {
  for (const [id, entry] of Array.from(cachedResults.entries())) {
    if (entry.scope !== scope) continue
    cachedResults.delete(id)
    const pending = pendingDisposes.get(id)
    if (pending) {
      clearTimeout(pending)
      pendingDisposes.delete(id)
    }
  }
}

/** Acquires a mount lease on a session/terminal `scope`, cancelling pending teardown. */
export function acquireIntelligentUiScope(scope: string): void {
  const pending = pendingScopeDisposes.get(scope)
  if (pending) {
    clearTimeout(pending)
    pendingScopeDisposes.delete(scope)
  }
  activeScopes.set(scope, (activeScopes.get(scope) ?? 0) + 1)
}

/** Releases a session/terminal `scope` lease and disposes its pool slice once unmounted. */
export function releaseIntelligentUiScope(
  scope: string,
  onDisposeScope: () => void,
): void {
  const next = (activeScopes.get(scope) ?? 1) - 1
  if (next > 0) {
    activeScopes.set(scope, next)
    return
  }
  activeScopes.delete(scope)
  const existing = pendingScopeDisposes.get(scope)
  if (existing) clearTimeout(existing)
  const timer = setTimeout(() => {
    pendingScopeDisposes.delete(scope)
    if ((activeScopes.get(scope) ?? 0) > 0) return
    clearCachedScope(scope)
    onDisposeScope()
  }, DISPOSE_GRACE_MS)
  pendingScopeDisposes.set(scope, timer)
}

/** Builds a calm, jargon-free follow-up prompt for the error card's `Fix in chat` action. */
export function buildFixInChatPrompt(error: VelaUiError | undefined): string {
  switch (error?.code) {
    case 'timeout':
      return 'Please fix the interactive `vela-ui` view above — it timed out while running.'
    case 'memory_limit':
      return 'Please fix the interactive `vela-ui` view above — it exceeded the memory limit.'
    case 'security_error':
      return 'Please fix the interactive `vela-ui` view above — it used a restricted operation.'
    case 'node_limit':
    case 'depth_limit':
      return 'Please fix the interactive `vela-ui` view above — it exceeded the display size limit.'
    default:
      return 'Please fix the interactive `vela-ui` view above — it failed to render.'
  }
}
