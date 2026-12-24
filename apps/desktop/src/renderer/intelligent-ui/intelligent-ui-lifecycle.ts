/**
 * Pure identity, bounded caching, and deferred-disposal lifecycle helpers shared
 * by `IntelligentUiBlock` and `IntelligentUiContext` without circular imports.
 */

import { markdownAlnumForms } from '../../shared/herdr-live-match.ts'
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
const MAX_COMMITTED_ENTRIES = 256
const MAX_HERDR_PREVIEW_SCOPES = 32
const MAX_HERDR_PREVIEW_PER_SCOPE = 8
const SOURCE_HEAD_LEN = 64
const MIN_SOURCE_HEAD_MATCH_LEN = 12
const DISPOSE_GRACE_MS = 100

type CachedEntry = {
  readonly scope: string
  readonly result: VelaUiRenderResult
}

type HerdrPreviewEntry = {
  readonly instanceId: string
  readonly slotKey: string
  sourceHead: string
  alnumHead: string
  alnumWithUrlsHead: string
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
const committedIdByKey = new Map<string, string>()
const herdrPreviewByScope = new Map<string, HerdrPreviewEntry[]>()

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

function normalizeSourceHead(source: string | undefined): string {
  if (!source) return ''
  return source.replace(/\s+/g, '').slice(0, SOURCE_HEAD_LEN)
}

function normalizeAlnumHeads(source: string | undefined): {
  readonly stripped: string
  readonly withUrls: string
} {
  if (!source) return { stripped: '', withUrls: '' }
  const forms = markdownAlnumForms(source)
  return {
    stripped: forms.stripped.slice(0, SOURCE_HEAD_LEN),
    withUrls: forms.withUrls.slice(0, SOURCE_HEAD_LEN),
  }
}

function headsMatch(previewHead: string, committedHead: string): boolean {
  if (
    previewHead.length < MIN_SOURCE_HEAD_MATCH_LEN ||
    committedHead.length < MIN_SOURCE_HEAD_MATCH_LEN
  ) {
    return false
  }
  return (
    committedHead.startsWith(previewHead) ||
    previewHead.startsWith(committedHead)
  )
}

function recordHerdrPreviewHandoff(
  scope: string,
  slotKey: string,
  instanceId: string,
  source: string | undefined,
): void {
  const sourceHead = normalizeSourceHead(source)
  const alnum = normalizeAlnumHeads(source)
  let list = herdrPreviewByScope.get(scope)
  if (!list) {
    list = []
    putBounded(herdrPreviewByScope, scope, list, MAX_HERDR_PREVIEW_SCOPES)
  }
  const existing = list.find((entry) => entry.instanceId === instanceId)
  if (existing) {
    if (sourceHead.length >= existing.sourceHead.length) {
      existing.sourceHead = sourceHead
    }
    if (alnum.stripped.length >= existing.alnumHead.length) {
      existing.alnumHead = alnum.stripped
    }
    if (alnum.withUrls.length >= existing.alnumWithUrlsHead.length) {
      existing.alnumWithUrlsHead = alnum.withUrls
    }
    return
  }
  list.push({
    instanceId,
    slotKey,
    sourceHead,
    alnumHead: alnum.stripped,
    alnumWithUrlsHead: alnum.withUrls,
  })
  if (list.length > MAX_HERDR_PREVIEW_PER_SCOPE) list.shift()
}

function consumeHerdrPreviewHandoff(
  scope: string,
  source: string | undefined,
): string | undefined {
  const list = herdrPreviewByScope.get(scope)
  if (!list?.length) return undefined
  const committedHead = normalizeSourceHead(source)
  const committedAlnum = normalizeAlnumHeads(source)
  const idx = list.findIndex(
    (entry) =>
      headsMatch(entry.sourceHead, committedHead) ||
      headsMatch(entry.alnumHead, committedAlnum.stripped) ||
      headsMatch(entry.alnumWithUrlsHead, committedAlnum.withUrls) ||
      headsMatch(entry.alnumHead, committedAlnum.withUrls),
  )
  if (idx < 0) return undefined
  const [matched] = list.splice(idx, 1)
  if (list.length === 0) herdrPreviewByScope.delete(scope)
  return matched?.instanceId
}

function removeHerdrPreviewInstance(instanceId: string): void {
  for (const [scope, list] of Array.from(herdrPreviewByScope.entries())) {
    const idx = list.findIndex((entry) => entry.instanceId === instanceId)
    if (idx < 0) continue
    list.splice(idx, 1)
    if (list.length === 0) herdrPreviewByScope.delete(scope)
  }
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
 * both Vela `LiveStreamTurn -> MessageView` and Herdr `HerdrLivePreviewTurn -> MessageView`
 * commits so user edits survive turn settlement without historical turns stealing state.
 */
export function resolveIntelligentUiInstanceId(
  blockScope: CodeBlockScope | undefined,
  offset: number | undefined,
  sessionScope: string,
  reactId: string,
  source?: string,
): string {
  if (blockScope?.sessionId) {
    const slotKey = `${blockScope.blockKey}:${offset ?? 0}`
    if (blockScope.messageId) {
      const committedKey = `${sessionScope}\u0000${blockScope.sessionId}\u0000m:${blockScope.messageId}\u0000${slotKey}`
      const existingId = committedIdByKey.get(committedKey)
      if (existingId) return existingId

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
            committedIdByKey,
            committedKey,
            liveId,
            MAX_COMMITTED_ENTRIES,
          )
          return liveId
        }
      }

      const herdrPreviewId = consumeHerdrPreviewHandoff(sessionScope, source)
      if (herdrPreviewId) {
        putBounded(
          committedIdByKey,
          committedKey,
          herdrPreviewId,
          MAX_COMMITTED_ENTRIES,
        )
        return herdrPreviewId
      }

      const committedId = boundIntelligentUiId(
        `iui:${blockScope.sessionId}:m:${blockScope.messageId}:${slotKey}`,
      )
      putBounded(
        committedIdByKey,
        committedKey,
        committedId,
        MAX_COMMITTED_ENTRIES,
      )
      return committedId
    }

    const runKey = blockScope.runId ?? 'live'
    const liveId = boundIntelligentUiId(
      `iui:${blockScope.sessionId}:r:${runKey}:${slotKey}`,
    )
    if (blockScope.live && blockScope.blockKey !== 'herdr-live-preview') {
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

  return boundIntelligentUiId(`iui:${sessionScope}:u:${reactId}:${offset ?? 0}`)
}

/** Records/refreshes a live Herdr preview block's handoff entry as streaming chunks commit. */
export function registerHerdrPreviewHandoff(
  sessionScope: string,
  blockScope: CodeBlockScope | undefined,
  offset: number | undefined,
  instanceId: string,
  source: string,
): void {
  if (
    blockScope?.live &&
    !blockScope.messageId &&
    blockScope.blockKey === 'herdr-live-preview'
  ) {
    recordHerdrPreviewHandoff(
      sessionScope,
      `${blockScope.blockKey}:${offset ?? 0}`,
      instanceId,
      source,
    )
  }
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
 * or live-preview -> committed handoff) preserve VM state without flicker.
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
    removeHerdrPreviewInstance(instanceId)
    onDispose()
  }, DISPOSE_GRACE_MS)
  pendingDisposes.set(instanceId, timer)
}

function clearCachedScope(scope: string): void {
  herdrPreviewByScope.delete(scope)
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
