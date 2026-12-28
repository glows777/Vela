/**
 * Pure leaf types and structural equality helpers for Herdr Sidechain Subagent
 * JSONL drill-down and Active Background Subagent/Teammate `Working` keep-alive.
 *
 * Kept free of runtime imports so `shared/herdr.ts`, `shared/herdr-snapshot-equal.ts`,
 * `shared/herdr-snapshot-delta.ts`, main services, and renderer share an acyclic graph.
 */

import type { Message, MessageToolCall } from './bridge-messages.ts'
import type { CanonicalTurn } from './herdr-canonical.ts'
import type { OutputImage } from './images.ts'

export type HerdrActiveSubagentKind =
  | 'claude_bg'
  | 'claude_teammate'
  | 'pi'
  | 'agy'
  | 'codex'

export type HerdrActiveSubagentEntry = {
  id: string
  kind: HerdrActiveSubagentKind
  callId?: string
  agentId?: string
  name?: string
  description?: string
  launchedAtMs: number
}

export type HerdrActiveSubagentsState = {
  count: number
  entries: HerdrActiveSubagentEntry[]
  checkedAtMs: number
}

type HerdrSubagentTranscriptStatus =
  | 'ready'
  | 'missing'
  | 'unsupported'
  | 'error'

export type HerdrSubagentTranscriptInput = {
  /** Live terminal address or `archived:<archiveId>` for read-only archived chats. */
  terminal: string
  /** Parent tool call identifier (`tool_use.id` / `toolCall.id`). */
  toolUseId: string
  /** Optional trailing line cap (defaults to 400, clamped to [1, 1000]). */
  limit?: number
}

export type HerdrSubagentTranscriptResult<TMessage = Message> = {
  status: HerdrSubagentTranscriptStatus
  toolUseId: string
  engine?: string
  agentType?: string
  description?: string
  finished: boolean
  messages: TMessage[]
  canonicalTurns?: CanonicalTurn<TMessage, MessageToolCall, OutputImage>[]
  totalLines: number
  hasEarlier: boolean
  error?: string
}

function sameActiveSubagentEntry(
  a: HerdrActiveSubagentEntry,
  b: HerdrActiveSubagentEntry,
): boolean {
  if (a === b) return true
  return (
    a.id === b.id &&
    a.kind === b.kind &&
    a.callId === b.callId &&
    a.agentId === b.agentId &&
    a.name === b.name &&
    a.description === b.description &&
    a.launchedAtMs === b.launchedAtMs
  )
}

export function sameHerdrActiveSubagentsState(
  a: HerdrActiveSubagentsState,
  b: HerdrActiveSubagentsState,
): boolean {
  if (a === b) return true
  if (
    a.count !== b.count ||
    a.checkedAtMs !== b.checkedAtMs ||
    a.entries.length !== b.entries.length
  ) {
    return false
  }
  for (let i = 0; i < a.entries.length; i++) {
    if (!sameActiveSubagentEntry(a.entries[i]!, b.entries[i]!)) return false
  }
  return true
}
