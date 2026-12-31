/**
 * Pure, Electron-free incremental JSONL usage parsers for `claude`, `codex`,
 * `agy`, and `pi` transcript streams.
 */

import { basename } from 'node:path'
import { stripTranscriptExtension } from '../herdr/transcript-store/addressing.ts'
import type {
  CodexTotalSnapshot,
  NormalizedUsageEvent,
  ParserCarryState,
} from './types.ts'

export type FileDeltaEngine = 'claude' | 'codex' | 'agy' | 'pi'

export type ParseDeltaContext = {
  host: string
  filePath: string
  startOffsetBytes: number
  fallbackTsMs: number
  carry: ParserCarryState
}

export type ParseDeltaResult = {
  events: NormalizedUsageEvent[]
  nextCarry: ParserCarryState
  purgeCodexFallback?: boolean
}

function asObj(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function nonNegInt(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return 0
  }
  return Math.trunc(value)
}

function readString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

export function parseTimestampMs(value: unknown, fallbackMs: number): number {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value > 1e11 ? Math.trunc(value) : Math.trunc(value * 1000)
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed) && parsed > 0) return Math.trunc(parsed)
  }
  return Math.trunc(fallbackMs)
}

export function decodeCarryState(
  lastModel: string | null,
  lastTotalJson: string | null,
): ParserCarryState {
  const carry: ParserCarryState = {
    lastModel: lastModel?.trim() || null,
    cwd: null,
    sessionId: null,
  }
  if (!lastTotalJson) return carry
  try {
    const parsed = asObj(JSON.parse(lastTotalJson))
    if (!parsed) return carry
    carry.cwd = readString(parsed.cwd)
    carry.sessionId = readString(parsed.sessionId)
    const totals = asObj(parsed.codexTotals)
    if (totals) {
      carry.codexTotals = {
        hasTokenUsageRecord: totals.hasTokenUsageRecord === true,
        emittedTokenCount: totals.emittedTokenCount === true,
        inputTokens: nonNegInt(totals.inputTokens),
        cachedInputTokens: nonNegInt(totals.cachedInputTokens),
        cacheWriteTokens: nonNegInt(totals.cacheWriteTokens),
        outputTokens: nonNegInt(totals.outputTokens),
        reasoningTokens: nonNegInt(totals.reasoningTokens),
      }
    }
  } catch {
    // Ignore malformed carry metadata; parser rebuilds cleanly from subsequent records.
  }
  return carry
}

export function encodeCarryState(carry: ParserCarryState): {
  lastModel: string | null
  lastTotalJson: string | null
} {
  const payload: Record<string, unknown> = {}
  if (carry.cwd) payload.cwd = carry.cwd
  if (carry.sessionId) payload.sessionId = carry.sessionId
  if (carry.codexTotals) payload.codexTotals = carry.codexTotals
  return {
    lastModel: carry.lastModel,
    lastTotalJson:
      Object.keys(payload).length > 0 ? JSON.stringify(payload) : null,
  }
}

function hasAnyUsage(ev: {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  costUsdRaw: number | null
}): boolean {
  return (
    ev.inputTokens +
      ev.outputTokens +
      ev.cacheReadTokens +
      ev.cacheWriteTokens >
      0 ||
    (ev.costUsdRaw !== null && ev.costUsdRaw > 0)
  )
}

function eventTotalTokens(ev: NormalizedUsageEvent): number {
  return (
    ev.inputTokens + ev.outputTokens + ev.cacheReadTokens + ev.cacheWriteTokens
  )
}

function deriveFileStem(filePath: string): string {
  return stripTranscriptExtension(basename(filePath))
}

function deriveAgyConversationId(filePath: string): string {
  const match = /[/\\]brain[/\\]([^/\\]+)[/\\]/.exec(filePath)
  return match?.[1] || deriveFileStem(filePath)
}

function parseJsonLines(
  lines: readonly string[],
): Array<{ index: number; rec: Record<string, unknown> }> {
  const out: Array<{ index: number; rec: Record<string, unknown> }> = []
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]?.trim()
    if (trimmed?.[0] !== '{') continue
    try {
      const rec = asObj(JSON.parse(trimmed))
      if (rec) out.push({ index: i, rec })
    } catch {
      // Skip malformed/corrupt line without dropping the rest of the file.
    }
  }
  return out
}

function parseClaudeDelta(
  records: ReadonlyArray<{ index: number; rec: Record<string, unknown> }>,
  ctx: ParseDeltaContext,
): ParseDeltaResult {
  const nextCarry: ParserCarryState = { ...ctx.carry }
  const deduped = new Map<string, NormalizedUsageEvent>()
  const fallbackSession = deriveFileStem(ctx.filePath)

  for (const { index, rec } of records) {
    const cwd = readString(rec.cwd)
    if (cwd) nextCarry.cwd = cwd
    const sid = readString(rec.sessionId)
    if (sid) nextCarry.sessionId = sid

    if (rec.type !== 'assistant') continue
    const msg = asObj(rec.message)
    const usage = asObj(msg?.usage)
    if (!msg || !usage) continue

    const model = readString(msg.model) ?? nextCarry.lastModel ?? 'unknown'
    if (model !== 'unknown') nextCarry.lastModel = model

    const sessionId = sid ?? nextCarry.sessionId ?? fallbackSession
    const messageId =
      readString(msg.id) ??
      readString(rec.uuid) ??
      `off-${ctx.startOffsetBytes}-${index}`
    const id = `claude:${sessionId}:${messageId}`

    const details = asObj(usage.output_tokens_details)
    const inputTokens = nonNegInt(usage.input_tokens)
    const cacheReadTokens = nonNegInt(usage.cache_read_input_tokens)
    const cacheWriteTokens = nonNegInt(usage.cache_creation_input_tokens)
    const outputTokens = nonNegInt(usage.output_tokens)
    const reasoningTokens = nonNegInt(details?.thinking_tokens)
    const rawCost =
      typeof rec.costUSD === 'number' &&
      Number.isFinite(rec.costUSD) &&
      rec.costUSD > 0
        ? rec.costUSD
        : null

    const candidate: NormalizedUsageEvent = {
      id,
      host: ctx.host,
      engine: 'claude',
      sourceKind: rec.isSidechain === true ? 'subagent' : 'main',
      sessionId,
      filePath: ctx.filePath,
      cwd: nextCarry.cwd,
      projectSlug: null,
      model,
      tsMs: parseTimestampMs(rec.timestamp, ctx.fallbackTsMs),
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      reasoningTokens,
      costUsdRaw: rawCost,
    }
    if (!hasAnyUsage(candidate)) continue

    const existing = deduped.get(id)
    if (
      !existing ||
      candidate.outputTokens > existing.outputTokens ||
      (candidate.outputTokens === existing.outputTokens &&
        eventTotalTokens(candidate) >= eventTotalTokens(existing))
    ) {
      deduped.set(id, candidate)
    }
  }

  return { events: [...deduped.values()], nextCarry }
}

function parseCodexDelta(
  records: ReadonlyArray<{ index: number; rec: Record<string, unknown> }>,
  ctx: ParseDeltaContext,
): ParseDeltaResult {
  const nextCarry: ParserCarryState = {
    ...ctx.carry,
    codexTotals: ctx.carry.codexTotals
      ? { ...ctx.carry.codexTotals }
      : {
          hasTokenUsageRecord: false,
          emittedTokenCount: false,
          inputTokens: 0,
          cachedInputTokens: 0,
          cacheWriteTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
        },
  }
  const totals: CodexTotalSnapshot = nextCarry.codexTotals!
  const fallbackSession = deriveFileStem(ctx.filePath)
  let purgeCodexFallback = false

  // If this file emits authoritative `token_usage_record` entries, never also
  // count `event_msg.token_count` frames from the same file; purge any prior
  // fallback rows emitted in earlier batches or incremental scans.
  if (!totals.hasTokenUsageRecord) {
    for (const { rec } of records) {
      if (rec.type === 'token_usage_record') {
        totals.hasTokenUsageRecord = true
        if (totals.emittedTokenCount) {
          purgeCodexFallback = true
          totals.emittedTokenCount = false
        }
        break
      }
    }
  }

  const events: NormalizedUsageEvent[] = []
  for (const { index, rec } of records) {
    const payload = asObj(rec.payload)
    if (!payload) continue

    if (rec.type === 'session_meta') {
      const sid = readString(payload.id)
      if (sid) nextCarry.sessionId = sid
      const cwd = readString(payload.cwd)
      if (cwd) nextCarry.cwd = cwd
      continue
    }

    if (rec.type === 'turn_context') {
      const model = readString(payload.model)
      if (model) nextCarry.lastModel = model
      const cwd = readString(payload.cwd)
      if (cwd) nextCarry.cwd = cwd
      continue
    }

    if (rec.type === 'token_usage_record') {
      const usage = asObj(payload.usage)
      if (!usage) continue
      const model =
        readString(payload.model) ?? nextCarry.lastModel ?? 'unknown'
      if (model !== 'unknown') nextCarry.lastModel = model
      const sessionId =
        readString(payload.session_id) ??
        readString(payload.thread_id) ??
        nextCarry.sessionId ??
        fallbackSession
      nextCarry.sessionId = sessionId
      const responseId =
        readString(payload.response_id) ??
        `${sessionId}:ord-${typeof rec.ordinal === 'number' ? rec.ordinal : `${ctx.startOffsetBytes}-${index}`}`
      const rawInput = nonNegInt(usage.input_tokens)
      const cached = nonNegInt(usage.cached_input_tokens)
      const ev: NormalizedUsageEvent = {
        id: `codex:${responseId}`,
        host: ctx.host,
        engine: 'codex',
        sourceKind: 'main',
        sessionId,
        filePath: ctx.filePath,
        cwd: nextCarry.cwd,
        projectSlug: null,
        model,
        tsMs: parseTimestampMs(rec.timestamp, ctx.fallbackTsMs),
        inputTokens: Math.max(0, rawInput - cached),
        outputTokens: nonNegInt(usage.output_tokens),
        cacheReadTokens: cached,
        cacheWriteTokens: nonNegInt(usage.cache_write_input_tokens),
        reasoningTokens: nonNegInt(usage.reasoning_output_tokens),
        costUsdRaw: null,
      }
      if (hasAnyUsage(ev)) events.push(ev)
      continue
    }

    if (
      rec.type === 'event_msg' &&
      payload.type === 'token_count' &&
      !totals.hasTokenUsageRecord
    ) {
      const info = asObj(payload.info)
      const totalUsage = asObj(info?.total_token_usage)
      if (!totalUsage) continue

      const curInput = nonNegInt(totalUsage.input_tokens)
      const curCached = nonNegInt(totalUsage.cached_input_tokens)
      const curCacheWrite = nonNegInt(totalUsage.cache_write_input_tokens)
      const curOutput = nonNegInt(totalUsage.output_tokens)
      const curReasoning = nonNegInt(totalUsage.reasoning_output_tokens)

      const dRawInput = Math.max(0, curInput - totals.inputTokens)
      const dCached = Math.max(0, curCached - totals.cachedInputTokens)
      const dCacheWrite = Math.max(0, curCacheWrite - totals.cacheWriteTokens)
      const dOutput = Math.max(0, curOutput - totals.outputTokens)
      const dReasoning = Math.max(0, curReasoning - totals.reasoningTokens)

      totals.inputTokens = Math.max(totals.inputTokens, curInput)
      totals.cachedInputTokens = Math.max(totals.cachedInputTokens, curCached)
      totals.cacheWriteTokens = Math.max(totals.cacheWriteTokens, curCacheWrite)
      totals.outputTokens = Math.max(totals.outputTokens, curOutput)
      totals.reasoningTokens = Math.max(totals.reasoningTokens, curReasoning)

      if (
        dRawInput === 0 &&
        dCached === 0 &&
        dCacheWrite === 0 &&
        dOutput === 0
      ) {
        continue
      }
      const sessionId = nextCarry.sessionId ?? fallbackSession
      const totalCounter =
        nonNegInt(totalUsage.total_tokens) || curInput + curOutput
      const ev: NormalizedUsageEvent = {
        id: `codex-tc:${sessionId}:${totalCounter}:${typeof rec.ordinal === 'number' ? rec.ordinal : `${ctx.startOffsetBytes}-${index}`}`,
        host: ctx.host,
        engine: 'codex',
        sourceKind: 'token_count_fallback',
        sessionId,
        filePath: ctx.filePath,
        cwd: nextCarry.cwd,
        projectSlug: null,
        model: nextCarry.lastModel ?? 'unknown',
        tsMs: parseTimestampMs(rec.timestamp, ctx.fallbackTsMs),
        inputTokens: Math.max(0, dRawInput - dCached),
        outputTokens: dOutput,
        cacheReadTokens: dCached,
        cacheWriteTokens: dCacheWrite,
        reasoningTokens: dReasoning,
        costUsdRaw: null,
      }
      if (hasAnyUsage(ev)) {
        totals.emittedTokenCount = true
        events.push(ev)
      }
    }
  }

  return {
    events,
    nextCarry,
    ...(purgeCodexFallback ? { purgeCodexFallback: true } : {}),
  }
}

function parseAgyDelta(
  records: ReadonlyArray<{ index: number; rec: Record<string, unknown> }>,
  ctx: ParseDeltaContext,
): ParseDeltaResult {
  const nextCarry: ParserCarryState = { ...ctx.carry }
  const conversationId = deriveAgyConversationId(ctx.filePath)
  const events: NormalizedUsageEvent[] = []

  for (const { index, rec } of records) {
    const rtype = rec.type
    if (rtype !== 'PLANNER_RESPONSE' && rtype !== 'CHECKPOINT') continue
    if (typeof rec.status === 'string' && rec.status !== 'DONE') continue

    const explicitModel = readString(rec.model)
    if (rtype === 'PLANNER_RESPONSE' && explicitModel) {
      nextCarry.lastModel = explicitModel
    }
    const model = explicitModel ?? nextCarry.lastModel ?? 'unknown'
    const cwd = readString(rec.cwd) ?? readString(rec.workspace)
    if (cwd) nextCarry.cwd = cwd

    const stepKey =
      typeof rec.step_index === 'number' && Number.isFinite(rec.step_index)
        ? String(Math.trunc(rec.step_index))
        : `off-${ctx.startOffsetBytes}-${index}`
    const sourceKind = rtype === 'CHECKPOINT' ? 'checkpoint' : 'main'
    const tsMs = parseTimestampMs(rec.created_at, ctx.fallbackTsMs)

    const ev: NormalizedUsageEvent = {
      id: `agy:${conversationId}:${sourceKind}:${stepKey}:${tsMs}`,
      host: ctx.host,
      engine: 'agy',
      sourceKind,
      sessionId: conversationId,
      filePath: ctx.filePath,
      cwd: nextCarry.cwd,
      projectSlug: null,
      model,
      tsMs,
      inputTokens: nonNegInt(rec.input_tokens),
      outputTokens: nonNegInt(rec.output_tokens),
      cacheReadTokens: nonNegInt(rec.cache_read_tokens),
      cacheWriteTokens: nonNegInt(rec.cache_write_tokens),
      reasoningTokens: nonNegInt(rec.thinking_tokens),
      costUsdRaw: null,
    }
    if (hasAnyUsage(ev)) events.push(ev)
  }

  return { events, nextCarry }
}

function parsePiDelta(
  records: ReadonlyArray<{ index: number; rec: Record<string, unknown> }>,
  ctx: ParseDeltaContext,
): ParseDeltaResult {
  const nextCarry: ParserCarryState = { ...ctx.carry }
  const sessionFileSlug = deriveFileStem(ctx.filePath)
  const events: NormalizedUsageEvent[] = []

  for (const { index, rec } of records) {
    if (rec.type === 'session') {
      const sid = readString(rec.id)
      if (sid) nextCarry.sessionId = sid
      const cwd = readString(rec.cwd)
      if (cwd) nextCarry.cwd = cwd
      continue
    }
    if (rec.type !== 'message') continue
    const msg = asObj(rec.message)
    if (msg?.role !== 'assistant') continue
    const usage = asObj(msg.usage)
    if (!usage) continue

    const rawModel = readString(msg.model)
    const provider = readString(msg.provider)
    const model =
      rawModel ??
      (provider ? `${provider}/unknown` : (nextCarry.lastModel ?? 'unknown'))
    if (model !== 'unknown') nextCarry.lastModel = model

    const costObj = asObj(usage.cost)
    const totalCost = costObj?.total
    const costUsdRaw =
      typeof totalCost === 'number' &&
      Number.isFinite(totalCost) &&
      (totalCost > 0 || costObj?.totalFromProvider === true)
        ? totalCost
        : null

    const entryId = readString(rec.id) ?? `off-${ctx.startOffsetBytes}-${index}`
    const ev: NormalizedUsageEvent = {
      id: `pi:${sessionFileSlug}:${entryId}`,
      host: ctx.host,
      engine: 'pi',
      sourceKind: 'main',
      sessionId: nextCarry.sessionId ?? sessionFileSlug,
      filePath: ctx.filePath,
      cwd: nextCarry.cwd,
      projectSlug: null,
      model,
      tsMs: parseTimestampMs(rec.timestamp ?? msg.timestamp, ctx.fallbackTsMs),
      inputTokens: nonNegInt(usage.input),
      outputTokens: nonNegInt(usage.output),
      cacheReadTokens: nonNegInt(usage.cacheRead),
      cacheWriteTokens: nonNegInt(usage.cacheWrite),
      reasoningTokens: nonNegInt(usage.reasoning),
      costUsdRaw,
    }
    if (hasAnyUsage(ev)) events.push(ev)
  }

  return { events, nextCarry }
}

export function parseEngineDeltaLines(
  engine: FileDeltaEngine,
  lines: readonly string[],
  ctx: ParseDeltaContext,
): ParseDeltaResult {
  if (lines.length === 0) return { events: [], nextCarry: { ...ctx.carry } }
  const records = parseJsonLines(lines)
  switch (engine) {
    case 'claude':
      return parseClaudeDelta(records, ctx)
    case 'codex':
      return parseCodexDelta(records, ctx)
    case 'agy':
      return parseAgyDelta(records, ctx)
    case 'pi':
      return parsePiDelta(records, ctx)
  }
}
