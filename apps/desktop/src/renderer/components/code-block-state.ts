import { createContext } from 'react'

export type CodeBlockScope = {
  sessionId: string
  runId?: string
  messageId?: string
  live: boolean
  blockKey: string
  baseOffset?: number
}

export type CodeBlockViewState = {
  wrapped: boolean
  scrollLeft: number
}

const MAX_SAVED = 500
const MAX_HANDOFF_SESSIONS = 64
const MAX_HANDOFF_PER_SESSION = 64

const savedByKey = new Map<string, CodeBlockViewState>()
const handoffBySession = new Map<
  string,
  { runId: string; entries: Map<string, CodeBlockViewState> }
>()

/** Provides the owning block identity without breaking `MARKDOWN_COMPONENTS` reference stability. */
export const CodeBlockScopeContext = createContext<CodeBlockScope | undefined>(
  undefined,
)

const slotKeyOf = (scope: CodeBlockScope, offset: number) =>
  `${scope.blockKey}:${offset}`

const persistentKeyOf = (scope: CodeBlockScope, slotKey: string) =>
  scope.messageId
    ? `${scope.sessionId}\u0000m:${scope.messageId}\u0000${slotKey}`
    : `${scope.sessionId}\u0000r:${scope.runId ?? 'live'}\u0000${slotKey}`

function putBounded<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  map.delete(key)
  map.set(key, value)
  if (map.size <= max) return
  const oldest = map.keys().next().value
  if (oldest !== undefined) map.delete(oldest)
}

function isDefault(
  state: CodeBlockViewState,
  defaultWrapped: boolean,
): boolean {
  return state.wrapped === defaultWrapped && state.scrollLeft <= 0
}

function matchingHandoff(scope: CodeBlockScope, slotKey: string) {
  if (scope.live) return undefined
  const handoff = handoffBySession.get(scope.sessionId)
  if (!handoff || (handoff.runId !== 'live' && scope.runId !== handoff.runId)) {
    return undefined
  }
  const entry = handoff.entries.get(slotKey)
  return entry ? { handoff, entry } : undefined
}

/** Pure read suitable for `useState` initializers (safe under React StrictMode double-invoke). */
export function peekCodeBlockState(
  scope: CodeBlockScope | undefined,
  offset: number | undefined,
): CodeBlockViewState | undefined {
  if (!scope?.sessionId || offset === undefined) return undefined
  const slotKey = slotKeyOf(scope, offset)
  const saved = savedByKey.get(persistentKeyOf(scope, slotKey))
  if (saved) return saved
  return matchingHandoff(scope, slotKey)?.entry
}

/**
 * Adopts a live code block's pending Wrap/scroll handoff once into the committed block's key.
 * Subsequent reads (including StrictMode effect replays) return the persisted entry.
 */
export function consumeCodeBlockHandoff(
  scope: CodeBlockScope | undefined,
  offset: number | undefined,
): CodeBlockViewState | undefined {
  if (!scope?.sessionId || offset === undefined) return undefined
  const slotKey = slotKeyOf(scope, offset)
  const key = persistentKeyOf(scope, slotKey)
  const saved = savedByKey.get(key)
  if (saved) return saved
  const match = matchingHandoff(scope, slotKey)
  if (!match) return undefined
  match.handoff.entries.delete(slotKey)
  if (match.handoff.entries.size === 0) {
    handoffBySession.delete(scope.sessionId)
  }
  savedByKey.delete(
    `${scope.sessionId}\u0000r:${match.handoff.runId}\u0000${slotKey}`,
  )
  putBounded(savedByKey, key, match.entry, MAX_SAVED)
  return match.entry
}

/** Records non-default Wrap/scroll state immediately so commit handoff sees it before unmount. */
export function saveCodeBlockState(
  scope: CodeBlockScope | undefined,
  offset: number | undefined,
  next: CodeBlockViewState,
  defaultWrapped = false,
): void {
  if (!scope?.sessionId || offset === undefined) return
  const slotKey = slotKeyOf(scope, offset)
  const key = persistentKeyOf(scope, slotKey)
  if (isDefault(next, defaultWrapped)) {
    savedByKey.delete(key)
    if (scope.live) {
      const handoff = handoffBySession.get(scope.sessionId)
      if (handoff && (!scope.runId || handoff.runId === scope.runId)) {
        handoff.entries.delete(slotKey)
        if (handoff.entries.size === 0) handoffBySession.delete(scope.sessionId)
      }
    }
    return
  }
  const copy: CodeBlockViewState = {
    wrapped: next.wrapped,
    scrollLeft: Math.max(0, next.scrollLeft),
  }
  putBounded(savedByKey, key, copy, MAX_SAVED)
  if (!scope.live) return
  const runId = scope.runId ?? 'live'
  let handoff = handoffBySession.get(scope.sessionId)
  if (!handoff || handoff.runId !== runId) {
    handoff = { runId, entries: new Map() }
  }
  putBounded(handoff.entries, slotKey, copy, MAX_HANDOFF_PER_SESSION)
  putBounded(handoffBySession, scope.sessionId, handoff, MAX_HANDOFF_SESSIONS)
}

/** Drops any unspent handoff left behind by an earlier failed or interrupted run in this session. */
export function clearStaleCodeBlockHandoff(
  sessionId: string,
  runId: string,
): void {
  const handoff = handoffBySession.get(sessionId)
  if (handoff && handoff.runId !== runId) {
    handoffBySession.delete(sessionId)
  }
}
