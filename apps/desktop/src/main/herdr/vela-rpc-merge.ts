/**
 * Pure merge and cross-page tool-folding helpers for `vela-rpc` transcript refreshes
 * and backward pagination (`loadEarlier`). Keeps already-loaded earlier pages intact
 * across live tail refreshes unless history resets or diverges.
 */

import type { Message, MessageToolCall } from '../../shared/bridge.ts'
import type {
  HerdrContextUsage,
  HerdrTranscriptState,
} from '../../shared/herdr.ts'
import type { BridgedMessage } from '../runtime-history.ts'
import { foldToolResults } from '../runtime-stream.ts'
import { asRecord } from './parsers/normalize.ts'
import type { SessionBinding } from './parsers/types.ts'

export type RemoteVelaToolRow = BridgedMessage

export type RemoteVelaSessionResult = {
  messages: Message[]
  prevCursor?: string
  model?: string
  effort?: string
  contextUsage?: HerdrContextUsage
  title?: string
  unmatchedToolRows?: RemoteVelaToolRow[]
}

function isVelaNoticeMessage(msg: Message): boolean {
  return msg.role === 'system' && msg.id.startsWith('notify:')
}

function collectToolResultIds(content: unknown): string[] {
  if (!Array.isArray(content)) return []
  const ids: string[] = []
  for (const part of content) {
    const rec = asRecord(part)
    if (rec?.type === 'tool_result' && typeof rec.toolCallId === 'string') {
      ids.push(rec.toolCallId)
    }
  }
  return ids
}

export function hasUnmatchedToolResult(
  content: unknown,
  byId: ReadonlyMap<string, MessageToolCall>,
): boolean {
  return collectToolResultIds(content).some((id) => !byId.has(id))
}

/**
 * Folds previously unmatched `role === 'tool'` rows from a newer page into an older page's
 * assistant tool calls, carrying forward any rows that remain unmatched for future `loadEarlier` calls.
 */
export function foldPendingRemoteToolRows(
  olderMessages: readonly Message[],
  pendingToolRows: readonly RemoteVelaToolRow[] | undefined,
  olderUnmatchedToolRows: readonly RemoteVelaToolRow[] | undefined,
): RemoteVelaToolRow[] | undefined {
  const stillUnmatched: RemoteVelaToolRow[] = [
    ...(olderUnmatchedToolRows ?? []),
  ]
  if (pendingToolRows?.length) {
    const byId = new Map<string, MessageToolCall>()
    for (const msg of olderMessages) {
      if (!msg.tools?.length) continue
      for (const tool of msg.tools) byId.set(tool.id, tool)
    }
    for (const row of pendingToolRows) {
      if (byId.size > 0) {
        foldToolResults(row.content, byId, row)
      }
      if (hasUnmatchedToolResult(row.content, byId)) {
        stillUnmatched.push(row)
      }
    }
  }
  return stillUnmatched.length > 0 ? stillUnmatched : undefined
}

function foldTailToolRowsIntoPrefix(
  prefix: readonly Message[],
  tailUnmatched: readonly RemoteVelaToolRow[] | undefined,
  cachedPending: readonly RemoteVelaToolRow[] | undefined,
  keepPending: boolean,
): { prefix: Message[]; pendingRemoteToolRows?: RemoteVelaToolRow[] } {
  if (!tailUnmatched?.length) {
    return {
      prefix: [...prefix],
      ...(keepPending && cachedPending?.length
        ? { pendingRemoteToolRows: [...cachedPending] }
        : {}),
    }
  }
  const needed = new Set<string>()
  for (const row of tailUnmatched) {
    for (const id of collectToolResultIds(row.content)) needed.add(id)
  }
  const byId = new Map<string, MessageToolCall>()
  const nextPrefix = prefix.map((msg) => {
    if (!msg.tools?.some((tool) => needed.has(tool.id))) return msg
    return {
      ...msg,
      tools: msg.tools.map((tool) => {
        if (!needed.has(tool.id)) return tool
        const clone = { ...tool }
        byId.set(clone.id, clone)
        return clone
      }),
    }
  })
  const stillUnmatched: RemoteVelaToolRow[] = []
  for (const row of tailUnmatched) {
    if (byId.size > 0) foldToolResults(row.content, byId, row)
    if (hasUnmatchedToolResult(row.content, byId)) stillUnmatched.push(row)
  }
  if (!keepPending) return { prefix: nextPrefix }
  const seen = new Set<string>()
  const combined: RemoteVelaToolRow[] = []
  for (const row of [...(cachedPending ?? []), ...stillUnmatched]) {
    if (seen.has(row.id)) continue
    seen.add(row.id)
    combined.push(row)
  }
  return {
    prefix: nextPrefix,
    ...(combined.length > 0 ? { pendingRemoteToolRows: combined } : {}),
  }
}

/** True when `current` still retains the earliest non-notice message from `previous`. */
export function sharesVelaHistoryAnchor(
  previous: readonly Message[],
  current: readonly Message[],
): boolean {
  const first = previous.find((msg) => !isVelaNoticeMessage(msg))
  if (!first) return current.length === 0
  return current.some((msg) => msg.id === first.id)
}

/**
 * Merges a fresh `--recent` `vela-rpc` tail page onto an already-cached same-session transcript.
 * Preserves the loaded older prefix and `cachedPrevCursor` whenever the fresh tail overlaps an
 * older cached prefix; replaces cleanly when the tail covers the session start or diverges.
 */
export function mergeVelaRpcRefresh(input: {
  cachedMessages: readonly Message[]
  cachedPrevCursor?: string
  cachedPendingRemoteToolRows?: readonly RemoteVelaToolRow[]
  page: RemoteVelaSessionResult
}): {
  messages: Message[]
  prevCursor?: string
  pendingRemoteToolRows?: RemoteVelaToolRow[]
} {
  const {
    cachedMessages,
    cachedPrevCursor,
    cachedPendingRemoteToolRows,
    page,
  } = input
  if (
    cachedMessages.length === 0 ||
    page.messages.length === 0 ||
    !page.prevCursor
  ) {
    return {
      messages: page.messages,
      prevCursor: page.prevCursor,
      pendingRemoteToolRows: page.unmatchedToolRows,
    }
  }
  const cachedIndexById = new Map<string, number>()
  for (let i = 0; i < cachedMessages.length; i += 1) {
    const msg = cachedMessages[i]!
    if (!isVelaNoticeMessage(msg)) cachedIndexById.set(msg.id, i)
  }
  let anchorIdx = -1
  for (const msg of page.messages) {
    if (isVelaNoticeMessage(msg)) continue
    const idx = cachedIndexById.get(msg.id)
    if (idx !== undefined) {
      anchorIdx = idx
      break
    }
  }
  if (anchorIdx <= 0) {
    return {
      messages: page.messages,
      prevCursor: page.prevCursor,
      pendingRemoteToolRows: page.unmatchedToolRows,
    }
  }
  const rawPrefix = cachedMessages.slice(0, anchorIdx)
  if (!rawPrefix.some((msg) => !isVelaNoticeMessage(msg))) {
    return {
      messages: page.messages,
      prevCursor: page.prevCursor,
      pendingRemoteToolRows: page.unmatchedToolRows,
    }
  }
  const freshIds = new Set(page.messages.map((msg) => msg.id))
  const folded = foldTailToolRowsIntoPrefix(
    rawPrefix.filter((msg) => !freshIds.has(msg.id)),
    page.unmatchedToolRows,
    cachedPendingRemoteToolRows,
    Boolean(cachedPrevCursor),
  )
  return {
    messages: [...folded.prefix, ...page.messages],
    prevCursor: cachedPrevCursor,
    pendingRemoteToolRows: folded.pendingRemoteToolRows,
  }
}

/** Prepends a fetched `--before` page onto a `vela-rpc` state and folds pending cross-page tools. */
export function applyVelaRpcEarlierPage(input: {
  address: string
  binding: Extract<SessionBinding, { kind: 'vela-rpc' }>
  cached: HerdrTranscriptState<Message>
  pendingRemoteToolRows?: readonly RemoteVelaToolRow[]
  page: RemoteVelaSessionResult
}): {
  state: HerdrTranscriptState<Message>
  prevCursor?: string
  pendingRemoteToolRows?: RemoteVelaToolRow[]
} {
  const { address, binding, cached, pendingRemoteToolRows, page } = input
  const existingIds = new Set(cached.messages.map((m) => m.id))
  const older = page.messages.filter((m) => !existingIds.has(m.id))
  const nextPending = foldPendingRemoteToolRows(
    older,
    pendingRemoteToolRows,
    page.unmatchedToolRows,
  )
  const messages = [...older, ...cached.messages]
  const sessionTitle = cached.sessionTitle ?? page.title
  const model = cached.model ?? page.model
  const effort = cached.effort ?? page.effort
  const contextUsage = cached.contextUsage ?? page.contextUsage
  return {
    state: {
      terminal: address,
      binding,
      messages,
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      ...(cached.permissionMode
        ? { permissionMode: cached.permissionMode }
        : {}),
      ...(contextUsage ? { contextUsage } : {}),
      ...(sessionTitle ? { sessionTitle } : {}),
      hasEarlier: Boolean(page.prevCursor),
      totalLines: messages.length,
    },
    prevCursor: page.prevCursor,
    pendingRemoteToolRows: nextPending,
  }
}
