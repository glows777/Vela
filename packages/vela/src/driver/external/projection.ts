import { createHash } from 'node:crypto'
import type { VelaDatabase } from '../../db/index.ts'
import {
  type DriverTurnRequest,
  type DriverTurnResult,
  LostRunOwnershipError,
} from '../../runtime/driver.ts'
import { appendExternalMessageInTx } from '../../runtime/external-transcript.ts'
import type { ProviderUsage } from '../../shared/provider-types.ts'
import { resolveRunSilenceAndDepth } from '../runtime-turn.ts'
import { insertUsageRecord } from '../session/db-store.ts'
import { nativeBinding, saveBinding } from './native-session.ts'
import type {
  NativeReport,
  NativeResult,
  NativeToolUpdate,
} from './transport.ts'

export function projectInput(db: VelaDatabase, run: DriverTurnRequest) {
  db.transaction(() => {
    for (const item of run.inputs) {
      const text =
        item.payload.rawText ??
        item.payload.text ??
        (item.source === 'approval' ? item.payload.reason : undefined)
      if (
        (typeof text !== 'string' || !text) &&
        !Array.isArray(item.payload.attachments)
      )
        continue
      appendExternalMessageInTx(
        db,
        run,
        `external-input-${item.id}`,
        { role: 'user', content: typeof text === 'string' ? text : '' },
        {
          ...(typeof item.payload.clientMessageId === 'string' && {
            clientMessageIds: [item.payload.clientMessageId],
          }),
          ...(Array.isArray(item.payload.attachments) && {
            attachments: item.payload.attachments,
          }),
        },
      )
    }
  })
}
/** Read committed parts in branch order so a parked turn can resume in a new process. */
function combinedReply(db: VelaDatabase, run: DriverTurnRequest) {
  return db
    .all<{ body: string }>(
      `SELECT json_extract(part.value,'$.text') AS body
     FROM vela_messages m, json_each(m.content_json,'$.content') part
     WHERE m.session_id=? AND m.run_id=? AND m.role='assistant'
       AND json_type(m.details_json,'$.nativePart')='object'
       AND json_extract(part.value,'$.type')='text'
     ORDER BY m.seq,part.key`,
      run.sessionId,
      run.runId,
    )
    .map((row) => row.body)
    .filter((body) => body.trim())
    .join('\n\n')
}

export type ExternalReplyBlock =
  | {
      type: 'text' | 'thinking'
      text: string
      index?: number
      commentary?: boolean
    }
  | { type: 'tool'; id: string }

export function projectResult(
  db: VelaDatabase,
  run: DriverTurnRequest,
  result: NativeResult,
  driver: string,
  nativeId: string,
  thinking: string,
  tools: NativeToolUpdate[],
  native?: { final: boolean; beforeId?: string },
  meta?: { blocks?: ExternalReplyBlock[]; durationMs?: number },
): DriverTurnResult {
  const completed = result.status === 'completed'
  const silent =
    completed &&
    (result.silent || resolveRunSilenceAndDepth(db, run.runId, 0).isSilent)
  const terminal = completed && (!native || native.final)
  if (!completed && !result.report) return result
  if (silent && !result.report && !native) return { ...result, silent: true }
  return db.transaction(() => {
    if (
      !db.get(
        "SELECT 1 FROM runs WHERE id=? AND owner_token=? AND status='running'",
        run.runId,
        run.ownerToken,
      )
    )
      throw new LostRunOwnershipError(run.runId)
    const messageId =
      native && result.resultId
        ? `external-result-${createHash('sha256')
            .update(JSON.stringify([nativeId, result.resultId]))
            .digest('hex')}`
        : `external-reply-${run.runId}`
    if (
      native &&
      db.get(
        'SELECT 1 FROM usage_records WHERE session_id=? AND message_id=?',
        run.sessionId,
        messageId,
      )
    )
      throw Error('Received a stale native result')
    if (native && completed) {
      const binding = nativeBinding(db, run.sessionId, nativeId)
      if (native.final)
        saveBinding(db, run.sessionId, { ...binding, history: 'confirmed' })
      if (result.before && native.beforeId)
        db.run(
          "UPDATE vela_messages SET details_json=json_patch(coalesce(details_json,'{}'),?) WHERE session_id=? AND id=? AND role='user' AND run_id=?",
          JSON.stringify({ nativeFork: { nativeId, point: result.before } }),
          run.sessionId,
          native.beforeId,
          run.runId,
        )
    }
    const report = result.report ?? {}
    const key = `external-usage:${run.sessionId}`
    const saved =
      !native &&
      db.get<{ value_json: string }>(
        'SELECT value_json FROM kv_meta WHERE key=?',
        key,
      )
    const previous = saved
      ? (JSON.parse(saved.value_json) as {
          nativeId: string
          cost?: NativeReport['cost']
          stats?: NativeReport['stats']
        })
      : undefined
    const prior = previous?.nativeId === nativeId ? previous : undefined
    const stats = report.stats
    const baseline = report.before ?? prior?.stats
    const delta = (n: number | undefined, base: number | undefined) =>
      n !== undefined && base !== undefined && n >= base ? n - base : undefined
    const inputTokens = stats
      ? delta(stats.input, baseline?.input)
      : report.usage?.inputTokens
    const outputTokens = stats
      ? delta(stats.output, baseline?.output)
      : report.usage?.outputTokens
    const cacheReadTokens = stats
      ? delta(stats.cacheRead, baseline?.cacheRead)
      : (report.usage?.cachedReadTokens ?? undefined)
    const cacheWriteTokens = stats
      ? delta(stats.cacheWrite, baseline?.cacheWrite)
      : (report.usage?.cachedWriteTokens ?? undefined)
    const cost = native
      ? report.cost?.currency === 'USD'
        ? report.cost.amount
        : undefined
      : stats
        ? delta(stats.cost, baseline?.cost)
        : report.cost?.currency === 'USD'
          ? delta(
              report.cost.amount,
              report.costBefore?.currency === 'USD'
                ? report.costBefore.amount
                : prior?.cost?.currency === 'USD'
                  ? prior.cost.amount
                  : 0,
            )
          : undefined
    const session = db.get<{ model: string | null }>(
      'SELECT model FROM sessions WHERE id=?',
      run.sessionId,
    )!
    const model = report.model ?? session.model ?? driver
    const usage: ProviderUsage = {
      ...(inputTokens !== undefined && {
        inputTokens:
          inputTokens + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0),
      }),
      outputTokens,
      inputTokenDetails: {
        noCacheTokens: inputTokens,
        cacheReadTokens,
        cacheWriteTokens,
      },
      outputTokenDetails: {
        reasoningTokens: report.usage?.thoughtTokens ?? undefined,
      },
      raw: {
        driver,
        source: native
          ? 'native'
          : stats
            ? 'get_session_stats'
            : report.usage
              ? 'PromptResponse.usage'
              : 'unreported',
        report,
      },
    }
    if (completed && !silent)
      appendExternalMessageInTx(
        db,
        run,
        messageId,
        {
          role: 'assistant',
          content: [
            ...(thinking
              ? [{ type: 'thinking' as const, text: thinking }]
              : []),
            { type: 'text', text: result.replyText ?? '' },
          ],
        },
        {
          ...(tools.length && { tools }),
          ...(meta?.blocks?.length && { blocks: meta.blocks }),
          ...(meta?.durationMs !== undefined && {
            durationMs: meta.durationMs,
          }),
          ...(native && { nativePart: { final: native.final } }),
          ...(native &&
            result.after && { nativeFork: { nativeId, point: result.after } }),
        },
        {
          inputTokens,
          outputTokens,
          cacheReadTokens,
          cacheWriteTokens,
          costUsd: cost,
          model,
          usage,
        },
      )
    insertUsageRecord(
      db,
      run.sessionId,
      {
        model,
        ts: Date.now(),
        inputTokens: inputTokens ?? 0,
        outputTokens: outputTokens ?? 0,
        cacheReadTokens: cacheReadTokens ?? 0,
        cacheWriteTokens: cacheWriteTokens ?? 0,
        cost,
        usage,
      },
      { runId: run.runId, messageId },
    )
    if (!native)
      db.run(
        'INSERT INTO kv_meta(key,value_json,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at',
        key,
        JSON.stringify({
          nativeId,
          cost: report.cost ?? prior?.cost,
          stats: stats ?? prior?.stats,
        }),
        new Date().toISOString(),
      )
    if (!terminal) return result
    const outcome = silent
      ? { status: 'completed' as const, silent: true }
      : {
          status: 'completed' as const,
          replyText: native ? combinedReply(db, run) : result.replyText,
          assistantMessageId: messageId,
        }
    run.onTerminalCommitInTx?.(outcome)
    return { ...outcome, committedInTx: !!run.onTerminalCommitInTx }
  })
}
