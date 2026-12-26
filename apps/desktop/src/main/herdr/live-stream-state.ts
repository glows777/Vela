/**
 * Per-terminal entry state, structured delta transitions, and commit-matching rules
 * for `HerdrLiveStreamHub`. Cycle-free leaf module.
 */

import { projectLivePreviewDisplay } from '../../shared/display-projection/index.ts'
import type {
  HerdrLivePreview,
  HerdrLivePreviewPhase,
  HerdrLivePreviewSource,
} from '../../shared/herdr.ts'
import {
  previewMatchesCommittedMessage,
  truncatePreviewUtf8,
} from '../../shared/herdr-live-match.ts'
import type { LivePreviewTerminalContext } from './live-preview-context.ts'
import type { HerdrStructuredDelta } from './osc-7599.ts'

type PendingLivePreviewEmit = {
  text: string | null
  thinking: string | null
  phase: HerdrLivePreviewPhase
}

export type HubEntry = {
  address: string
  engine: string
  source: HerdrLivePreviewSource
  gen: number
  text: string | null
  thinking: string | null
  phase: HerdrLivePreviewPhase | null
  published: boolean
  publishedPhase: HerdrLivePreviewPhase | null
  lastEmitAt: number | null
  pendingEmit: PendingLivePreviewEmit | null
  textTruncated: boolean
  thinkingTruncated: boolean
  baseTotalLines: number
  baseLastMessageId: string | null
  turn: number
  hasStructuredTurn: boolean
  localVelaDirect: boolean
  structuredSessionId: string | null
  structuredRunId: string | null
  structuredLastSeq: number
  structuredResetOnNextDelta: boolean
  settlingTimer?: ReturnType<typeof setTimeout>
  emitTimer?: ReturnType<typeof setTimeout>
}

export type StructuredDeltaPushOptions = {
  engine?: string
  sessionId?: string
  runId?: string
  baseTotalLines?: number
  baseLastMessageId?: string | null
  turn?: number
  localVelaDirect?: boolean
  bypassWorkingGate?: boolean
  dedupSeq?: boolean
}

const DEFAULT_LOCAL_SETTLING_TTL_MS = 1200
const DEFAULT_REMOTE_SETTLING_TTL_MS = 2500
const DEFAULT_BLOCKED_SETTLING_TTL_MS = 800

export function computeSettlingTtl(
  ctx: LivePreviewTerminalContext | null,
  entry: HubEntry,
  opts: {
    localSettlingTtlMs?: number
    remoteSettlingTtlMs?: number
    blockedSettlingTtlMs?: number
  },
): number {
  if (ctx?.statusState === 'blocked') {
    return Math.max(
      0,
      opts.blockedSettlingTtlMs ?? DEFAULT_BLOCKED_SETTLING_TTL_MS,
    )
  }
  if (entry.localVelaDirect) {
    return Math.max(0, opts.localSettlingTtlMs ?? DEFAULT_LOCAL_SETTLING_TTL_MS)
  }
  return Math.max(
    0,
    ctx && ctx.machine !== null
      ? (opts.remoteSettlingTtlMs ?? DEFAULT_REMOTE_SETTLING_TTL_MS)
      : (opts.localSettlingTtlMs ?? DEFAULT_LOCAL_SETTLING_TTL_MS),
  )
}

export function acquireStructuredHubEntry(
  entries: Map<string, HubEntry>,
  address: string,
  delta: HerdrStructuredDelta,
  existing: HubEntry | undefined,
  ctx: LivePreviewTerminalContext | null,
  meta?: StructuredDeltaPushOptions,
): HubEntry {
  const desiredRunId =
    meta?.runId ?? (delta.type === 'turn_start' ? (delta.turnId ?? null) : null)
  const shouldResetDirect = Boolean(
    existing &&
      meta?.localVelaDirect &&
      ((meta.sessionId && existing.structuredSessionId !== meta.sessionId) ||
        (meta.runId && existing.structuredRunId !== meta.runId)),
  )

  if (!existing || shouldResetDirect) {
    if (existing) clearAllEntryTimers(existing)
    const created = makeFreshHubEntry({
      address,
      engine: meta?.engine ?? ctx?.engine ?? 'vela',
      gen: (existing?.gen ?? 0) + 1,
      baseTotalLines: meta?.baseTotalLines ?? ctx?.totalLines ?? 0,
      baseLastMessageId: meta?.baseLastMessageId ?? ctx?.lastMessageId ?? null,
      turn: meta?.turn ?? ctx?.turn ?? 0,
      hasStructuredTurn: true,
      localVelaDirect: Boolean(meta?.localVelaDirect),
      sessionId: meta?.sessionId ?? null,
      runId: desiredRunId,
    })
    entries.set(address, created)
    return created
  }

  if (!existing.hasStructuredTurn) {
    clearEntryEmitTimer(existing)
    existing.gen++
    existing.hasStructuredTurn = true
    existing.localVelaDirect = Boolean(meta?.localVelaDirect)
    existing.structuredSessionId =
      meta?.sessionId ?? existing.structuredSessionId
    existing.structuredRunId = desiredRunId ?? existing.structuredRunId
    existing.structuredLastSeq = -1
    existing.structuredResetOnNextDelta = false
    existing.textTruncated = false
    existing.thinkingTruncated = false
    existing.baseTotalLines =
      meta?.baseTotalLines ?? ctx?.totalLines ?? existing.baseTotalLines
    existing.baseLastMessageId =
      meta?.baseLastMessageId ??
      ctx?.lastMessageId ??
      existing.baseLastMessageId
    existing.turn = meta?.turn ?? ctx?.turn ?? existing.turn
  }
  return existing
}

export function makeFreshHubEntry(input: {
  address: string
  engine: string
  gen: number
  baseTotalLines: number
  baseLastMessageId: string | null
  turn: number
  hasStructuredTurn: boolean
  localVelaDirect: boolean
  sessionId: string | null
  runId: string | null
}): HubEntry {
  return {
    address: input.address,
    engine: input.engine,
    source: 'structured',
    gen: input.gen,
    text: null,
    thinking: null,
    phase: null,
    published: false,
    publishedPhase: null,
    lastEmitAt: null,
    pendingEmit: null,
    textTruncated: false,
    thinkingTruncated: false,
    baseTotalLines: input.baseTotalLines,
    baseLastMessageId: input.baseLastMessageId,
    turn: input.turn,
    hasStructuredTurn: input.hasStructuredTurn,
    localVelaDirect: input.localVelaDirect,
    structuredSessionId: input.sessionId,
    structuredRunId: input.runId,
    structuredLastSeq: -1,
    structuredResetOnNextDelta: false,
  }
}

export function resetHubEntryForTurn(
  entry: HubEntry,
  ctx: LivePreviewTerminalContext,
): void {
  entry.gen++
  clearAllEntryTimers(entry)
  Object.assign(entry, {
    engine: ctx.engine!,
    source: 'structured' as const,
    hasStructuredTurn: false,
    localVelaDirect: false,
    structuredSessionId: null,
    structuredRunId: null,
    structuredLastSeq: -1,
    structuredResetOnNextDelta: false,
    publishedPhase: null,
    lastEmitAt: null,
    pendingEmit: null,
    textTruncated: false,
    thinkingTruncated: false,
    turn: ctx.turn,
    baseTotalLines: ctx.totalLines,
    baseLastMessageId: ctx.lastMessageId,
  })
}

export function hasHubEntryContent(entry: HubEntry): boolean {
  return (
    (entry.text !== null && entry.text.length > 0) ||
    (entry.thinking !== null && entry.thinking.length > 0)
  )
}

/**
 * Evaluates whether a durable transcript commit supersedes `entry`.
 * Returns `'keep'` while structured streaming must survive an intervening mid-turn commit.
 */
export function evaluateTranscriptCommit(
  entry: HubEntry,
  state: {
    totalLines: number
    lastMessageId: string | null
    lastMessageRole?: string | null
    awaitingReply: boolean
    lastAssistantText?: string | null
  },
): 'clear' | 'keep' | 'noop' {
  if (!hasHubEntryContent(entry) && !entry.published) return 'noop'
  const matched =
    Boolean(entry.text) &&
    previewMatchesCommittedMessage(entry.text!, state.lastAssistantText)
  const advanced =
    (state.lastMessageId !== null &&
      state.lastMessageId !== entry.baseLastMessageId) ||
    state.totalLines > entry.baseTotalLines
  if (entry.phase === 'streaming') {
    if (state.awaitingReply && !matched) {
      entry.baseLastMessageId = state.lastMessageId
      entry.baseTotalLines = state.totalLines
      return 'keep'
    }
    // Require transcript advancement (or exact match) so a stale read of a prior turn never clears active streaming.
    return matched || advanced ? 'clear' : 'keep'
  }
  if (matched) return 'clear'
  // While settling, never clear on a user-only commit arriving before the assistant reply.
  if (state.awaitingReply && state.lastMessageRole === 'user') {
    entry.baseLastMessageId = state.lastMessageId
    entry.baseTotalLines = state.totalLines
    return 'noop'
  }
  return advanced ? 'clear' : 'noop'
}

export function buildLivePreviewUpdate(
  terminal: string,
  entry: HubEntry,
  text: string | null,
  thinking: string | null,
  phase: HerdrLivePreviewPhase,
  now: () => number,
): HerdrLivePreview {
  const projected = projectLivePreviewDisplay(text, {
    terminal,
    turn: entry.turn,
    streaming: phase === 'streaming' || entry.textTruncated,
  })
  return {
    terminal,
    engine: entry.engine,
    text,
    ...(thinking !== null
      ? { thinking }
      : text === null
        ? { thinking: null }
        : {}),
    source: entry.source,
    phase,
    baseTotalLines: entry.baseTotalLines,
    baseLastMessageId: entry.baseLastMessageId,
    turn: entry.turn,
    updatedAt: now(),
    ...(projected.displaySegments !== undefined
      ? { displaySegments: projected.displaySegments }
      : {}),
    ...(projected.plainPreview !== undefined
      ? { plainPreview: projected.plainPreview }
      : {}),
  }
}

export type StructuredDeltaOutcome =
  | { action: 'none' }
  | { action: 'clear' }
  | { action: 'emit'; text: string; thinking: string | null }
  | { action: 'settle' }

/** Applies one `HerdrStructuredDelta` to `entry` and returns the transition action for the hub. */
export function applyStructuredDeltaToEntry(
  entry: HubEntry,
  delta: HerdrStructuredDelta,
  ctx: LivePreviewTerminalContext | null,
  meta:
    | { baseTotalLines?: number; baseLastMessageId?: string | null }
    | undefined,
  maxBytes: number,
): StructuredDeltaOutcome {
  const resetIfNeeded = () => {
    if (!entry.structuredResetOnNextDelta) return
    entry.text = ''
    entry.thinking = null
    entry.textTruncated = false
    entry.thinkingTruncated = false
    entry.baseTotalLines =
      meta?.baseTotalLines ?? ctx?.totalLines ?? entry.baseTotalLines
    entry.baseLastMessageId =
      meta?.baseLastMessageId ?? ctx?.lastMessageId ?? entry.baseLastMessageId
    entry.structuredResetOnNextDelta = false
  }

  switch (delta.type) {
    case 'turn_start': {
      clearEntrySettlingTimer(entry)
      const isNewTurn = !delta.turnId || delta.turnId !== entry.structuredRunId
      let shouldClear = false
      if (isNewTurn) {
        shouldClear = entry.published || entry.pendingEmit !== null
        entry.text = null
        entry.thinking = null
        entry.phase = null
        entry.textTruncated = false
        entry.thinkingTruncated = false
        entry.structuredResetOnNextDelta = false
      }
      entry.structuredRunId = delta.turnId ?? null
      if (ctx) {
        entry.baseTotalLines = ctx.totalLines
        entry.baseLastMessageId = ctx.lastMessageId
        entry.turn = ctx.turn
      }
      return shouldClear ? { action: 'clear' } : { action: 'none' }
    }

    case 'thinking_delta': {
      if (!delta.delta) return { action: 'none' }
      clearEntrySettlingTimer(entry)
      resetIfNeeded()
      if (entry.thinkingTruncated && entry.phase === 'streaming') {
        return { action: 'none' }
      }
      const combined = (entry.thinking ?? '') + delta.delta
      const nextThinking = truncatePreviewUtf8(combined, maxBytes)
      if (nextThinking.length < combined.length) entry.thinkingTruncated = true
      if (nextThinking !== entry.thinking || entry.phase !== 'streaming') {
        entry.thinking = nextThinking
        entry.text = entry.text ?? ''
        entry.phase = 'streaming'
        return { action: 'emit', text: entry.text, thinking: entry.thinking }
      }
      return { action: 'none' }
    }

    case 'text_delta':
    case 'commentary_delta': {
      if (!delta.delta) return { action: 'none' }
      clearEntrySettlingTimer(entry)
      resetIfNeeded()
      if (entry.textTruncated && entry.phase === 'streaming') {
        return { action: 'none' }
      }
      const combined = (entry.text ?? '') + delta.delta
      const nextText = truncatePreviewUtf8(combined, maxBytes)
      if (nextText.length < combined.length) entry.textTruncated = true
      if (nextText !== entry.text || entry.phase !== 'streaming') {
        entry.text = nextText
        entry.phase = 'streaming'
        return {
          action: 'emit',
          text: entry.text,
          thinking: entry.thinking || null,
        }
      }
      return { action: 'none' }
    }

    case 'tool_start':
      entry.structuredResetOnNextDelta = true
      return { action: 'settle' }

    case 'turn_end':
      entry.structuredResetOnNextDelta = true
      return { action: 'settle' }

    case 'tool_end':
      return { action: 'none' }
  }
}

export function clearEntryEmitTimer(entry: HubEntry): void {
  if (entry.emitTimer) {
    clearTimeout(entry.emitTimer)
    entry.emitTimer = undefined
  }
}

export function clearEntrySettlingTimer(entry: HubEntry): void {
  if (entry.settlingTimer) {
    clearTimeout(entry.settlingTimer)
    entry.settlingTimer = undefined
  }
}

export function clearAllEntryTimers(entry: HubEntry): void {
  clearEntryEmitTimer(entry)
  clearEntrySettlingTimer(entry)
}
