/**
 * Per-terminal entry state, commit-matching rules, and Tier 2 PTY extraction / fallback
 * polling helpers for `HerdrLiveStreamHub`. Cycle-free leaf module.
 */

import {
  type HerdrLivePreview,
  type HerdrLivePreviewPhase,
  type HerdrLivePreviewSource,
  normalizeHerdrEngine,
} from '../../shared/herdr.ts'
import type { LivePreviewTerminalContext } from './live-preview-context.ts'
import {
  extractHerdrLivePreview,
  type LivePreviewSnapshot,
  previewMatchesCommittedMessage,
  truncatePreviewUtf8,
} from './live-preview-screen.ts'
import type { HerdrStructuredDelta } from './osc-7599.ts'

export type HubEntry = {
  address: string
  engine: string
  source: HerdrLivePreviewSource
  gen: number
  text: string | null
  thinking: string | null
  phase: HerdrLivePreviewPhase | null
  baseTotalLines: number
  baseLastMessageId: string | null
  turn: number
  structuredActive: boolean
  localVelaDirect: boolean
  structuredSessionId: string | null
  structuredRunId: string | null
  structuredLastSeq: number
  structuredResetOnNextDelta: boolean
  ptySnapshot: LivePreviewSnapshot | null
  ptyErrors: number
  ptyNulls: number
  ptyFirstNullAt: number | null
  pollTimer?: ReturnType<typeof setTimeout>
  settlingTimer?: ReturnType<typeof setTimeout>
  nullGraceTimer?: ReturnType<typeof setTimeout>
}

export function makeFreshHubEntry(input: {
  address: string
  engine: string
  source: HerdrLivePreviewSource
  gen: number
  baseTotalLines: number
  baseLastMessageId: string | null
  turn: number
  structuredActive: boolean
  localVelaDirect: boolean
  sessionId: string | null
  runId: string | null
}): HubEntry {
  return {
    address: input.address,
    engine: input.engine,
    source: input.source,
    gen: input.gen,
    text: null,
    thinking: null,
    phase: null,
    baseTotalLines: input.baseTotalLines,
    baseLastMessageId: input.baseLastMessageId,
    turn: input.turn,
    structuredActive: input.structuredActive,
    localVelaDirect: input.localVelaDirect,
    structuredSessionId: input.sessionId,
    structuredRunId: input.runId,
    structuredLastSeq: -1,
    structuredResetOnNextDelta: false,
    ptySnapshot: null,
    ptyErrors: 0,
    ptyNulls: 0,
    ptyFirstNullAt: null,
  }
}

export function resetHubEntryForTurn(
  entry: HubEntry,
  ctx: LivePreviewTerminalContext,
  normEngine: string,
): void {
  entry.gen++
  clearAllEntryTimers(entry)
  Object.assign(entry, {
    engine: ctx.engine!,
    source: normEngine === 'vela' ? 'structured' : 'pty',
    structuredActive: false,
    localVelaDirect: false,
    structuredSessionId: null,
    structuredRunId: null,
    structuredLastSeq: -1,
    structuredResetOnNextDelta: false,
    ptySnapshot: null,
    ptyErrors: 0,
    ptyNulls: 0,
    ptyFirstNullAt: null,
    turn: ctx.turn,
    baseTotalLines: ctx.totalLines,
    baseLastMessageId: ctx.lastMessageId,
  })
}

export function promoteEntryToStructured(
  entry: HubEntry,
  meta: {
    sessionId?: string
    runId?: string | null
    baseTotalLines?: number
    baseLastMessageId?: string | null
    turn?: number
    localVelaDirect?: boolean
  },
  ctx: LivePreviewTerminalContext | null,
): void {
  clearEntryPollAndNullTimers(entry)
  entry.gen++
  entry.source = 'structured'
  entry.structuredActive = true
  entry.localVelaDirect = Boolean(meta.localVelaDirect)
  entry.structuredSessionId = meta.sessionId ?? entry.structuredSessionId
  entry.structuredRunId = meta.runId ?? entry.structuredRunId
  entry.structuredLastSeq = -1
  entry.structuredResetOnNextDelta = false
  entry.ptySnapshot = null
  entry.ptyNulls = 0
  entry.ptyFirstNullAt = null
  entry.text = null
  entry.thinking = null
  entry.phase = null
  entry.baseTotalLines =
    meta.baseTotalLines ?? ctx?.totalLines ?? entry.baseTotalLines
  entry.baseLastMessageId =
    meta.baseLastMessageId ?? ctx?.lastMessageId ?? entry.baseLastMessageId
  entry.turn = meta.turn ?? ctx?.turn ?? entry.turn
}

export function hasHubEntryContent(entry: HubEntry): boolean {
  if (entry.source === 'structured') {
    return (
      (entry.text !== null && entry.text.length > 0) ||
      (entry.thinking !== null && entry.thinking.length > 0)
    )
  }
  return entry.text !== null || entry.thinking !== null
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
    awaitingReply: boolean
    lastAssistantText?: string | null
  },
): 'clear' | 'keep' | 'noop' {
  if (!hasHubEntryContent(entry)) return 'noop'
  const matched =
    Boolean(entry.text) &&
    previewMatchesCommittedMessage(entry.text!, state.lastAssistantText)
  if (entry.source === 'structured') {
    if (entry.phase === 'streaming' && state.awaitingReply && !matched) {
      entry.baseLastMessageId = state.lastMessageId
      entry.baseTotalLines = state.totalLines
      return 'keep'
    }
    const committed =
      !state.awaitingReply ||
      matched ||
      (entry.phase === 'settling' &&
        ((state.lastMessageId !== null &&
          state.lastMessageId !== entry.baseLastMessageId) ||
          state.totalLines > entry.baseTotalLines))
    return committed ? 'clear' : 'noop'
  }
  const committed =
    !state.awaitingReply ||
    (state.lastMessageId !== null &&
      state.lastMessageId !== entry.baseLastMessageId) ||
    matched ||
    (entry.phase === 'settling' && state.totalLines > entry.baseTotalLines)
  return committed ? 'clear' : 'noop'
}

export function buildLivePreviewUpdate(
  terminal: string,
  entry: HubEntry,
  text: string | null,
  thinking: string | null,
  phase: HerdrLivePreviewPhase,
  now: () => number,
): HerdrLivePreview {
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
  }
}

export type StructuredDeltaOutcome =
  | { action: 'none' }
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
    entry.baseTotalLines =
      meta?.baseTotalLines ?? ctx?.totalLines ?? entry.baseTotalLines
    entry.baseLastMessageId =
      meta?.baseLastMessageId ?? ctx?.lastMessageId ?? entry.baseLastMessageId
    entry.structuredResetOnNextDelta = false
  }

  switch (delta.type) {
    case 'turn_start':
      clearEntrySettlingTimer(entry)
      if (
        delta.turnId &&
        entry.structuredRunId &&
        delta.turnId !== entry.structuredRunId
      ) {
        entry.text = null
        entry.thinking = null
        entry.phase = null
        entry.structuredResetOnNextDelta = false
      }
      if (delta.turnId) entry.structuredRunId = delta.turnId
      if (ctx) {
        entry.baseTotalLines = ctx.totalLines
        entry.baseLastMessageId = ctx.lastMessageId
        entry.turn = ctx.turn
      }
      return { action: 'none' }

    case 'thinking_delta': {
      if (!delta.delta) return { action: 'none' }
      clearEntrySettlingTimer(entry)
      resetIfNeeded()
      const nextThinking = truncatePreviewUtf8(
        (entry.thinking ?? '') + delta.delta,
        maxBytes,
      )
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
      const nextText = truncatePreviewUtf8(
        (entry.text ?? '') + delta.delta,
        maxBytes,
      )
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
      return { action: 'settle' }

    case 'tool_end':
      return { action: 'none' }
  }
}

function clearEntryNullGraceTimer(entry: HubEntry): void {
  if (entry.nullGraceTimer) {
    clearTimeout(entry.nullGraceTimer)
    entry.nullGraceTimer = undefined
  }
}

export function clearEntrySettlingTimer(entry: HubEntry): void {
  if (entry.settlingTimer) {
    clearTimeout(entry.settlingTimer)
    entry.settlingTimer = undefined
  }
}

export function clearEntryPollAndNullTimers(entry: HubEntry): void {
  if (entry.pollTimer) {
    clearTimeout(entry.pollTimer)
    entry.pollTimer = undefined
  }
  clearEntryNullGraceTimer(entry)
}

export function clearAllEntryTimers(entry: HubEntry): void {
  clearEntryPollAndNullTimers(entry)
  clearEntrySettlingTimer(entry)
}

export type PtyHubHost = {
  readonly maxBytes: number
  readonly nullHoldMs: number
  readonly maxBackoffMs: number
  readonly inFlightAddresses: Set<string>
  hasEntry(address: string): boolean
  isActiveEntry(address: string, entry: HubEntry): boolean
  isStale(address: string, entry: HubEntry, gen: number): boolean
  isStopped(): boolean
  getContext(address: string): LivePreviewTerminalContext | null
  canTrack(ctx: LivePreviewTerminalContext): boolean
  canUseStream(
    address: string,
    normEngine: string,
    machine: string | null,
  ): boolean
  pollDelayFor(engine: string | null | undefined): number
  getPollReader(
    normEngine: string,
  ):
    | ((address: string) => Promise<{ text: string; complete: boolean }>)
    | undefined
  now(): number
  sync(address: string): void
  clear(address: string): void
  emitClear(address: string, entry: HubEntry): void
  emitUpdate(
    address: string,
    entry: HubEntry,
    text: string | null,
    thinking: string | null,
    phase: HerdrLivePreviewPhase,
  ): void
}

/** Applies a Tier 2 PTY screen snapshot with null-frame grace hold (never overrides active Tier 1). */
export function applyPtyScreenSnapshot(
  host: PtyHubHost,
  address: string,
  entry: HubEntry,
  ctx: LivePreviewTerminalContext,
  screen: string,
  isAltBuffer?: boolean,
): void {
  if (entry.structuredActive) return
  const next = extractHerdrLivePreview(ctx.engine, screen, entry.ptySnapshot, {
    lastUserPrompt: ctx.lastUserPrompt,
    afterToolStep: ctx.afterToolStep,
    maxBytes: host.maxBytes,
    isAltBuffer,
  })
  if (next) {
    entry.ptyNulls = 0
    entry.ptyFirstNullAt = null
    clearEntryNullGraceTimer(entry)
    if (
      next.text &&
      previewMatchesCommittedMessage(next.text, ctx.lastAssistantText)
    ) {
      host.clear(address)
      return
    }
    entry.source = 'pty'
    entry.ptySnapshot = next
    const nextThinking = next.thinking ?? null
    if (
      next.text !== entry.text ||
      nextThinking !== entry.thinking ||
      entry.phase !== 'streaming'
    ) {
      entry.text = next.text
      entry.thinking = nextThinking
      entry.phase = 'streaming'
      entry.baseTotalLines = ctx.totalLines
      entry.baseLastMessageId = ctx.lastMessageId
      entry.turn = ctx.turn
      host.emitUpdate(address, entry, next.text, nextThinking, 'streaming')
    }
    return
  }

  if (!hasHubEntryContent(entry)) return
  const now = host.now()
  entry.ptyNulls++
  entry.ptyFirstNullAt ??= now
  const holdMs = host.nullHoldMs
  const elapsed = now - entry.ptyFirstNullAt
  if (entry.ptyNulls >= 2 && elapsed >= holdMs) {
    clearEntryNullGraceTimer(entry)
    entry.ptySnapshot = null
    entry.ptyNulls = 0
    entry.ptyFirstNullAt = null
    host.emitClear(address, entry)
    return
  }
  if (!entry.nullGraceTimer && holdMs > 0) {
    const remaining = Math.max(5, holdMs - elapsed)
    entry.nullGraceTimer = setTimeout(() => {
      entry.nullGraceTimer = undefined
      if (
        !host.isStopped() &&
        host.isActiveEntry(address, entry) &&
        !entry.structuredActive &&
        hasHubEntryContent(entry) &&
        entry.ptyFirstNullAt !== null
      ) {
        entry.ptySnapshot = null
        entry.ptyNulls = 0
        entry.ptyFirstNullAt = null
        host.emitClear(address, entry)
      }
    }, remaining)
    entry.nullGraceTimer.unref?.()
  }
}

/** Schedules a single-flight Tier 2 fallback poll timer on `entry`. */
export function schedulePtyPoll(
  host: PtyHubHost,
  address: string,
  entry: HubEntry,
  delayMs: number,
): void {
  if (entry.pollTimer) clearTimeout(entry.pollTimer)
  entry.pollTimer = setTimeout(() => {
    entry.pollTimer = undefined
    void runPtyPollOnce(host, address, entry)
  }, delayMs)
  entry.pollTimer.unref?.()
}

async function runPtyPollOnce(
  host: PtyHubHost,
  address: string,
  entry: HubEntry,
): Promise<void> {
  if (
    host.isStopped() ||
    entry.structuredActive ||
    host.inFlightAddresses.has(address) ||
    !host.isActiveEntry(address, entry)
  ) {
    return
  }
  const before = host.getContext(address)
  if (
    !before ||
    !host.canTrack(before) ||
    entry.turn !== before.turn ||
    entry.engine !== before.engine
  ) {
    host.sync(address)
    return
  }
  const normEngine = normalizeHerdrEngine(before.engine)!
  if (
    normEngine === 'vela' ||
    host.canUseStream(address, normEngine, before.machine)
  ) {
    host.sync(address)
    return
  }
  const reader = host.getPollReader(normEngine)
  if (!reader) {
    host.sync(address)
    return
  }
  const gen = entry.gen
  host.inFlightAddresses.add(address)
  let res: { text: string; complete: boolean }
  try {
    res = await reader(address)
  } catch {
    host.inFlightAddresses.delete(address)
    if (host.isStale(address, entry, gen)) {
      if (!host.isStopped() && host.hasEntry(address)) host.sync(address)
      return
    }
    schedulePtyPoll(
      host,
      address,
      entry,
      Math.min(
        host.maxBackoffMs,
        host.pollDelayFor(before.engine) * 2 ** Math.min(++entry.ptyErrors, 4),
      ),
    )
    return
  }
  host.inFlightAddresses.delete(address)
  if (host.isStale(address, entry, gen)) {
    if (!host.isStopped() && host.hasEntry(address)) host.sync(address)
    return
  }
  entry.ptyErrors = 0
  const ctx = host.getContext(address)
  if (
    !ctx ||
    !host.canTrack(ctx) ||
    entry.turn !== ctx.turn ||
    entry.engine !== ctx.engine
  ) {
    host.sync(address)
    return
  }
  if (res.complete) {
    applyPtyScreenSnapshot(host, address, entry, ctx, res.text)
  }
  if (!host.isStale(address, entry, gen) && !entry.structuredActive) {
    schedulePtyPoll(host, address, entry, host.pollDelayFor(ctx.engine))
  }
}
